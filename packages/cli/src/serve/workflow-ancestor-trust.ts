/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { WorkflowAncestorTrustHandler } from '@qwen-code/acp-bridge/workflowAncestorTrust';
import { getTrustedWorkflowAncestors } from '@qwen-code/qwen-code-core/agents/runtime/workflow-ancestors.js';
import {
  evaluateDaemonWorkflowAncestorTrust,
  type DaemonTrustPolicySnapshot,
} from '../config/daemon-trust-policy.js';
import type { WorkspaceGenerationGuard } from './workspace-registry.js';

// 【補足】このファイルの役割: ワークフロー実行時に、ACP 子プロセスから「対象ディレクトリの
// 祖先ディレクトリ群（ancestorDirs）は信頼済みか？」と問い合わせられたときに答える
// ハンドラーを、デーモン側の信頼ポリシーをもとに作る。
// - 呼び出し元: serve/run-qwen-serve.ts（readWorkflowTrustAdmission と
//   createWorkflowAncestorTrustHandler の両方を使う）。
// - ハンドラーの型定義: packages/acp-bridge/src/workflow-ancestor-trust.ts。
// - 実際の信頼判定ロジック: packages/cli/src/config/daemon-trust-policy.ts の
//   evaluateDaemonWorkflowAncestorTrust()。
// - 基本方針はフェイルクローズ: 少しでも状況が怪しければ全祖先を「未信頼（false）」で返す。

// 【補足】デーモンが公開中の信頼ポリシー。publication は信頼ポリシーが更新されるたびに
// 1 ずつ増える世代番号（run-qwen-serve.ts の trustMonitor.onSnapshot / onError で加算）。
// snapshot が undefined の場合はポリシー読込に失敗した状態を表す。
export interface WorkflowTrustPolicyPublication {
  readonly publication: number;
  readonly snapshot?: DaemonTrustPolicySnapshot;
}

// 【補足】ワークスペースを受け入れた（admission）時点で確定した世代番号とスナップショットの組。
export interface WorkflowTrustAdmission {
  readonly publication: number;
  readonly snapshot: DaemonTrustPolicySnapshot;
}

// 【補足】スナップショット読込中にポリシーが更新されていないことを確かめながら読む
// （楽観的並行制御: 読む前後で世代番号が同じなら整合しているとみなす）。
// 非同期の readSnapshot() の await 中に別のイベントで publication が進む可能性があるため。
// 3 回試して毎回変わっていたら例外を投げる。
export async function readWorkflowTrustAdmission(
  readSnapshot: () => Promise<DaemonTrustPolicySnapshot>,
  getPublished: () => WorkflowTrustPolicyPublication,
): Promise<WorkflowTrustAdmission> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const publication = getPublished().publication;
    const snapshot = await readSnapshot();
    if (getPublished().publication === publication) {
      return { publication, snapshot };
    }
  }
  throw new Error('Workflow trust policy changed during workspace admission.');
}

// 【補足】祖先ディレクトリ信頼判定ハンドラーを生成する。返すのは async 関数（クロージャ）で、
// ACP ブリッジ経由の問い合わせごとに呼ばれる。処理手順:
// 1. ワークスペースランタイムが閉じていない、かつ問い合わせ元セッションが現在の所有者か確認。
// 2. 公開中ポリシーが受け入れ時より新しければそちらを、そうでなければ受け入れ時のものを使う。
//    スナップショットが無い（読込失敗）なら拒否。
// 3. 対象ディレクトリから祖先一覧をデーモン側でも計算し、子プロセスが送ってきた
//    ancestorDirs と完全一致するか検証する（子プロセスの申告を鵜呑みにしないため）。
// 4. 信頼ポリシーで各祖先を評価し、1 つでも信頼済みなら結果と isCurrent を返す。
// isCurrent() は、ブリッジの I/O 後に呼び出し側が「判定時の前提（所有者・ポリシー世代）が
// まだ有効か」を再確認するための関数。例外が起きた場合もすべて拒否扱いにする。
// `Pick<WorkspaceGenerationGuard, 'closed'>` は型から 'closed' プロパティだけを取り出した型。
export function createWorkflowAncestorTrustHandler(options: {
  readonly generationGuard: Pick<WorkspaceGenerationGuard, 'closed'>;
  readonly admissionPolicy: WorkflowTrustAdmission;
  readonly getPublished: () => WorkflowTrustPolicyPublication;
  readonly isCurrentOwner: (sessionId: string) => boolean;
  readonly ideScopeCwd: string;
}): WorkflowAncestorTrustHandler {
  return async (context) => {
    const denied = () => ({
      trusted: context.ancestorDirs.map(() => false),
      isCurrent: () => false,
    });
    const isCurrentOwner = () =>
      !options.generationGuard.closed &&
      options.isCurrentOwner(context.sessionId);
    try {
      if (!isCurrentOwner()) return denied();
      const published = options.getPublished();
      const isCurrent = () => {
        try {
          return (
            isCurrentOwner() &&
            options.getPublished().publication === published.publication
          );
        } catch {
          return false;
        }
      };
      const snapshot =
        published.publication > options.admissionPolicy.publication
          ? published.snapshot
          : options.admissionPolicy.snapshot;
      if (!snapshot) return denied();
      // 【補足】第 2 引数の信頼判定コールバックは常に true を返す。ここでは信頼判定ではなく
      // 「祖先ディレクトリの一覧」を得ることだけが目的のため【推測】。
      const ancestors = await getTrustedWorkflowAncestors(
        context.canonicalTargetDir,
        async (directories) => directories.map(() => true),
      );
      if (
        !isCurrent() ||
        ancestors.length !== context.ancestorDirs.length ||
        ancestors.some((directory, i) => directory !== context.ancestorDirs[i])
      ) {
        return denied();
      }
      const trusted = evaluateDaemonWorkflowAncestorTrust(snapshot, {
        ...context,
        ideScopeCwd: options.ideScopeCwd,
      });
      return trusted.some(Boolean) ? { trusted, isCurrent } : denied();
    } catch {
      return denied();
    }
  };
}
