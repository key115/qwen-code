/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: デーモン（qwen serve）稼働中にワークスペース信頼ポリシー
// （trustedFolders / IDE 信頼 / folderTrust 設定）が変わったとき、各ワークスペースの
// ランタイム（WorkspaceRuntime）を新しい信頼状態で作り直して差し替える「リコンサイラ（reconciler）」。
// - 呼び出し元: packages/cli/src/serve/run-qwen-serve.ts で createWorkspaceTrustReconciler() を生成し、
//   config/daemon-trust-policy-monitor.ts のモニターに渡した onSnapshot から reconcile(snapshot) が呼ばれる。
// - 差し替えの状態遷移は workspace-registry.ts の beginReplacement → activateReplacement /
//   blockReplacement に委ねる。信頼判定そのものは config/daemon-trust-policy.ts の
//   evaluateDaemonWorkspaceTrust() が行う。
// - 「信頼の低下（trust decrease）」は安全側に倒すため、全ワークスペースを先に transitioning にして
//   旧ランタイムのドレイン（drain: 実行中処理の打ち切り・完了待ち）を並行開始してから、順に再構築する。
import {
  type DaemonTrustPolicySnapshot,
  type DaemonWorkspaceTrustDecision,
  evaluateDaemonWorkspaceTrust,
} from '../config/daemon-trust-policy.js';
import {
  createWorkspaceGenerationGuard,
  type WorkspaceEntry,
  type WorkspaceGenerationGuard,
  type WorkspaceRegistry,
  type WorkspaceRuntime,
} from './workspace-registry.js';

// 【補足】drainRuntime / disposeRuntime に渡す差し替え理由。現状は 1 種類のみの文字列リテラル型。
export type WorkspaceTrustReplacementReason = 'trust_reconfigured';

// 【補足】リコンサイラの依存をすべて外から注入するためのオプション（テスト容易性のための DI）。
// - registry: ワークスペースの状態とランタイム世代を管理するレジストリ。
// - readLatestSnapshot: ランタイム構築中にポリシーがさらに更新されていないか確認するための最新取得関数。
// - buildRuntime: 指定の信頼状態で新ランタイムを構築する（重い非同期処理）。
// - drainRuntime / disposeRuntime: 旧ランタイムの処理停止待ちと資源解放。
// - runtimeActivated: 新ランタイム有効化後のフック（ACP 接続の付け替え等）。任意。
// - materializationKey: 「信頼状態を具体化した結果」を比較するためのキー。省略時は targetTrusted の文字列。
//   run-qwen-serve.ts では trusted と束縛ワークスペース一覧（boundWorkspaces）を JSON 化したものを使う。
// - isTrustDecrease: 変更が信頼の低下かどうかの判定。省略時は「trusted → untrusted」のみを低下とみなす。
// - onError: エントリ単位のエラー通知（例外は外に投げずここへ集約する）。
export interface WorkspaceTrustReconcilerOptions {
  readonly registry: WorkspaceRegistry;
  readonly readLatestSnapshot: () => Promise<DaemonTrustPolicySnapshot>;
  readonly buildRuntime: (input: {
    entry: WorkspaceEntry;
    trusted: boolean;
    snapshot: DaemonTrustPolicySnapshot;
    decision: DaemonWorkspaceTrustDecision;
    generationGuard: WorkspaceGenerationGuard;
  }) => Promise<WorkspaceRuntime>;
  readonly drainRuntime: (
    runtime: WorkspaceRuntime,
    reason: WorkspaceTrustReplacementReason,
  ) => Promise<void>;
  readonly disposeRuntime: (
    runtime: WorkspaceRuntime,
    reason: WorkspaceTrustReplacementReason,
  ) => Promise<void>;
  readonly runtimeActivated?: (
    runtime: WorkspaceRuntime,
    previous: WorkspaceRuntime | undefined,
  ) => void | Promise<void>;
  readonly materializationKey?: (input: {
    entry: WorkspaceEntry;
    snapshot: DaemonTrustPolicySnapshot;
    decision: DaemonWorkspaceTrustDecision;
  }) => string;
  readonly isTrustDecrease?: (input: {
    entry: WorkspaceEntry;
    runtime: WorkspaceRuntime;
    nextMaterialization: string;
    decision: DaemonWorkspaceTrustDecision;
  }) => boolean;
  readonly onError?: (entry: WorkspaceEntry, error: unknown) => void;
}

// 【補足】reconcile() は新しいポリシースナップショットを受け取り、適用完了まで待てる Promise を返す。
export interface WorkspaceTrustReconciler {
  reconcile(snapshot: DaemonTrustPolicySnapshot): Promise<void>;
}

// 【補足】1 ワークスペース分の差し替え計画。applySnapshot() で作られ replace() で実行される。
// decrease=true の場合は事前に transitioning 化とドレイン開始を済ませ、その結果を drainResult に保持する。
interface PlannedReplacement {
  readonly entry: WorkspaceEntry;
  readonly previous: WorkspaceRuntime | undefined;
  readonly decision: DaemonWorkspaceTrustDecision;
  readonly materialization: string;
  readonly decrease: boolean;
  drainResult?: Promise<unknown | undefined>;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// 【補足】リコンサイラを生成するファクトリ関数（クラスではなくクロージャで状態を保持する TS/JS の定番パターン）。
// pendingSnapshot: まだ適用していない最新スナップショット（古いものは上書きされ、最新だけが適用される）。
// running: 実行中の適用ループの Promise。同時に 2 本走らないよう直列化するために使う。
export function createWorkspaceTrustReconciler(
  options: WorkspaceTrustReconcilerOptions,
): WorkspaceTrustReconciler {
  let pendingSnapshot: DaemonTrustPolicySnapshot | undefined;
  let running: Promise<void> | undefined;

  // 【補足】`a?.(...) ?? b` はオプショナル呼び出し: 関数が未指定なら undefined になり、?? で既定値へフォールバックする。
  const materializationKey = (
    entry: WorkspaceEntry,
    snapshot: DaemonTrustPolicySnapshot,
    decision: DaemonWorkspaceTrustDecision,
  ): string =>
    options.materializationKey?.({ entry, snapshot, decision }) ??
    String(decision.targetTrusted);

  // 【補足】ドレインの失敗を例外ではなく戻り値（エラーオブジェクト）として返す。
  // 事前に並行開始した Promise が reject のまま放置されて unhandled rejection にならないようにするため。
  const drainRuntime = async (
    runtime: WorkspaceRuntime,
  ): Promise<unknown | undefined> => {
    try {
      await options.drainRuntime(runtime, 'trust_reconfigured');
      return undefined;
    } catch (error) {
      return error;
    }
  };

  // 【補足】1 ワークスペースの差し替えを実行する。手順:
  // 1. 差し替え開始可否を確認（decrease は applySnapshot で開始済みなので、状態が変わっていないかだけ確認）。
  // 2. 旧ランタイムをドレイン → 破棄（ここまで終われば「封じ込め（contained）」完了）。
  // 3. 新ランタイムを構築。構築中にポリシーが更新されていたら最新で作り直す（for (;;) ループ）。
  // 4. 信頼ありの構築に失敗したら、信頼なし（untrusted）のフォールバックランタイムで動かし続ける。
  // 5. どちらも失敗したらエントリを blocked にする。
  const replace = async (
    planned: PlannedReplacement,
    snapshot: DaemonTrustPolicySnapshot,
  ): Promise<void> => {
    const { entry, previous } = planned;
    // 【補足】decrease の場合: 事前の beginReplacement 後に別処理で状態が変わっていたら何もしない。
    // それ以外: ここで beginReplacement し、開始できなければ（削除中など）中止する。
    if (planned.decrease) {
      if (
        entry.state !== 'transitioning' ||
        entry.current?.runtime !== previous
      ) {
        return;
      }
    } else {
      if (!options.registry.beginReplacement(entry, snapshot.revision)) return;
    }

    // 【補足】contained: 旧ランタイムを確実に停止・破棄できたか。旧ランタイムが無ければ最初から true。
    // false のまま失敗した場合は「封じ込め失敗」として、より深刻なエラーメッセージで blocked にする。
    let contained = previous === undefined;
    try {
      if (previous) {
        const drainError = await (planned.drainResult ??
          drainRuntime(previous));
        await options.disposeRuntime(previous, 'trust_reconfigured');
        contained = true;
        if (drainError) options.onError?.(entry, drainError);
      }

      // 【補足】構築中に新しいリビジョンが来たら desired* を更新して continue し、最新ポリシーで作り直す。
      // 新しいスナップショットは pendingSnapshot にも入れるので、他ワークスペースも後で再適用される。
      let desiredSnapshot = snapshot;
      let desiredDecision = planned.decision;
      for (;;) {
        // 【補足】世代ガードはランタイムごとに新規作成し、有効化されなかった候補では close() して無効化する。
        const generationGuard = createWorkspaceGenerationGuard();
        let candidate: WorkspaceRuntime;
        let candidateActivated = false;
        try {
          candidate = await options.buildRuntime({
            entry,
            trusted: desiredDecision.targetTrusted,
            snapshot: desiredSnapshot,
            decision: desiredDecision,
            generationGuard,
          });
        } catch (error) {
          generationGuard.close();
          // 【補足】untrusted での構築失敗はそれ以上安全な代替が無いため、そのまま外側の catch へ（blocked 化）。
          if (!desiredDecision.targetTrusted) throw error;

          // 【補足】trusted での構築失敗時は untrusted のランタイムで代替する（機能制限付きでも利用可能にする）。
          // この場合 appliedRevision=null・applyError に元のエラーを記録し、「ポリシーは未適用」と分かるようにする。
          const fallbackGuard = createWorkspaceGenerationGuard();
          let fallback: WorkspaceRuntime | undefined;
          let fallbackActivated = false;
          try {
            fallback = await options.buildRuntime({
              entry,
              trusted: false,
              snapshot: desiredSnapshot,
              decision: { ...desiredDecision, targetTrusted: false },
              generationGuard: fallbackGuard,
            });
            const latest = await options.readLatestSnapshot();
            if (latest.revision !== desiredSnapshot.revision) {
              pendingSnapshot = latest;
              desiredSnapshot = latest;
              desiredDecision = evaluateDaemonWorkspaceTrust(
                latest,
                entry.workspaceCwd,
              );
              entry.configuredRevision = latest.revision;
              continue;
            }
            options.registry.activateReplacement(
              entry,
              fallback,
              desiredSnapshot.revision,
            );
            fallbackActivated = true;
            entry.appliedRevision = null;
            entry.applyError = errorMessage(error);
            try {
              await options.runtimeActivated?.(fallback, previous);
            } catch (activationError) {
              options.onError?.(entry, activationError);
            }
            options.onError?.(entry, error);
            return;
          } catch (fallbackError) {
            // 【補足】AggregateError は複数の例外をまとめて 1 つにする標準の Error サブクラス。
            throw new AggregateError(
              [error, fallbackError],
              'Trusted runtime and untrusted fallback both failed to build.',
            );
          } finally {
            // 【補足】有効化に至らなかったフォールバック（リビジョン更新で continue した場合を含む）は必ず破棄する。
            if (!fallbackActivated) {
              fallbackGuard.close();
              if (fallback) {
                await options.disposeRuntime(fallback, 'trust_reconfigured');
              }
            }
          }
        }

        // 【補足】構築成功。構築中にポリシーが更新されていないか確認し、最新なら有効化する。
        // finally で「有効化されなかった候補」を確実に破棄し、リソースリークを防ぐ。
        try {
          const latest = await options.readLatestSnapshot();
          if (latest.revision !== desiredSnapshot.revision) {
            pendingSnapshot = latest;
            desiredSnapshot = latest;
            desiredDecision = evaluateDaemonWorkspaceTrust(
              latest,
              entry.workspaceCwd,
            );
            entry.configuredRevision = latest.revision;
            continue;
          }

          options.registry.activateReplacement(
            entry,
            candidate,
            desiredSnapshot.revision,
          );
          candidateActivated = true;
          try {
            await options.runtimeActivated?.(candidate, previous);
          } catch (activationError) {
            options.onError?.(entry, activationError);
          }
          return;
        } finally {
          if (!candidateActivated) {
            generationGuard.close();
            await options.disposeRuntime(candidate, 'trust_reconfigured');
          }
        }
      }
    } catch (error) {
      // 【補足】差し替え失敗。旧ランタイムを破棄済みなら current を外して blocked に、
      // 破棄前に失敗した（旧ランタイムが動き続けている可能性がある）なら「封じ込め失敗」として blocked にする。
      if (contained) {
        entry.current = undefined;
        options.registry.blockReplacement(entry, errorMessage(error));
      } else {
        options.registry.blockReplacement(
          entry,
          `Runtime containment failed: ${errorMessage(error)}`,
        );
      }
      options.onError?.(entry, error);
    }
  };

  // 【補足】1 つのスナップショットを全ワークスペースへ適用する。
  // フェーズ 1: 各エントリを分類して差し替え計画を作る。
  // フェーズ 2: 信頼低下の計画をすべて先に transitioning 化（新規リクエストを止める）。
  // フェーズ 3: 信頼低下の旧ランタイムのドレインを並行開始（await しない）。
  // フェーズ 4: 計画を順番に replace() する（直列実行）。
  // 信頼低下を最優先で止めることで、権限が下がったワークスペースで旧権限の処理が続く時間を最小化する【推測】。
  const applySnapshot = async (
    snapshot: DaemonTrustPolicySnapshot,
  ): Promise<void> => {
    const planned: PlannedReplacement[] = [];
    for (const entry of options.registry.listAllEntries()) {
      const current = entry.current;
      // 【補足】管理用スクラッチや稼働中会話由来のランタイムは差し替え対象外。リビジョンだけ進める。
      if (
        entry.state === 'active' &&
        (current?.runtime.provenance === 'managed-scratch' ||
          current?.runtime.provenance === 'live-conversation')
      ) {
        options.registry.advancePolicyRevision(entry, snapshot.revision);
        continue;
      }
      // 【補足】前回失敗して blocked のエントリは、新ポリシーで必ず再試行する。
      if (entry.state === 'blocked') {
        const decision = evaluateDaemonWorkspaceTrust(
          snapshot,
          entry.workspaceCwd,
        );
        planned.push({
          entry,
          previous: current?.runtime,
          decision,
          materialization: materializationKey(entry, snapshot, decision),
          decrease: false,
        });
        continue;
      }
      // 【補足】ドレイン中・差し替え中などはここでは触らず、設定リビジョンだけ記録する。
      if (!current || entry.state !== 'active') {
        entry.configuredRevision = snapshot.revision;
        continue;
      }
      const decision = evaluateDaemonWorkspaceTrust(
        snapshot,
        entry.workspaceCwd,
      );
      const materialization = materializationKey(entry, snapshot, decision);
      // 【補足】信頼状態も具体化キーも変わらなければランタイムを作り直す必要はない。
      if (
        current.runtime.trusted === decision.targetTrusted &&
        current.runtime.trustMaterialization === materialization
      ) {
        options.registry.advancePolicyRevision(entry, snapshot.revision);
        continue;
      }
      const decrease =
        options.isTrustDecrease?.({
          entry,
          runtime: current.runtime,
          nextMaterialization: materialization,
          decision,
        }) ??
        (current.runtime.trusted && !decision.targetTrusted);
      planned.push({
        entry,
        previous: current.runtime,
        decision,
        materialization,
        decrease,
      });
    }

    for (const item of planned) {
      if (item.decrease) {
        if (!options.registry.beginReplacement(item.entry, snapshot.revision)) {
          continue;
        }
      }
    }
    for (const item of planned) {
      if (item.decrease && item.previous) {
        item.drainResult = drainRuntime(item.previous);
      }
    }
    for (const item of planned) {
      await replace(item, snapshot);
    }
  };

  // 【補足】pendingSnapshot が尽きるまで適用を繰り返す（適用中に届いたスナップショットもここで拾う）。
  // ※ ここでの drain は「保留キューの消化」の意味で、ランタイムのドレインとは別物。
  const drain = async (): Promise<void> => {
    while (pendingSnapshot) {
      const snapshot = pendingSnapshot;
      pendingSnapshot = undefined;
      await applySnapshot(snapshot);
    }
  };

  // 【補足】適用ループを最大 1 本だけ走らせるシングルフライト（single-flight）制御。
  // 実行中なら同じ Promise を返し、終了直後に新しい pendingSnapshot が残っていれば再起動する。
  const ensureRunning = (): Promise<void> => {
    if (!running) {
      running = drain().finally(() => {
        running = undefined;
        if (pendingSnapshot) return ensureRunning();
        return undefined;
      });
    }
    return running;
  };

  return {
    reconcile(snapshot) {
      pendingSnapshot = snapshot;
      return ensureRunning();
    },
  };
}
