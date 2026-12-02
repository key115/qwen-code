/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { BuildTestReport, CommandResult } from '../build-test.js';
import type { CommandKind } from './sandboxed-exec.js';

export interface ToolchainRunArgs {
  root: string;
  changedFiles: string[];
  /**
   * The old paths of the files the diff renames (the plan's `renameFrom`).
   * `changedFiles` names a rename by its new path only, and what imported the
   * old one is no longer in any import graph — so a rename runs every suite
   * whole (`relatedTests`). Undefined is none.
   */
  // 名前変更されたファイルの変更前のパス（計画内の renameFrom）。
  // changedFiles には新しいパスしかなく、古いパスをインポートしていたファイルがインポートグラフに現れない。
  // このため名前変更があれば relatedTests は各スイートをすべて実行する。
  // undefined は該当なし。
  renamedFrom?: string[];
  timeout: number;
  /**
   * Gates the adapter's dependency-acquisition step — `npm ci`, or pnpm for a
   * pnpm lockfile, today.
   */
  // アダプターが依存関係を取得する工程を実行できるかを決める。
  // 現在は npm ci、または pnpm のロックファイルがあれば pnpm を使う。
  install: boolean;
  buildOnly?: boolean;
  /**
   * Whole-call wall-clock budget in seconds, measured from the top of the
   * call — undefined leaves the adapter its default (what the shell tool's
   * hard 600s ceiling leaves usable, floored at one per-command deadline).
   */
  // 呼び出し開始時点から測る、呼び出し全体の実時間上限（秒）。
  // undefined ならアダプターの既定値を使う。
  // シェルツールの上限 600 秒のうち利用可能な時間を使い、個別コマンド 1 回分の期限を下限とする。
  budget?: number;
  /**
   * The report a `--resume` call continues: its install and build are reused
   * as-is, and the continuation runs the suites it killed on a
   * budget-shortened deadline FIRST (their provisional results are replaced),
   * then the suites it could not reach at all. Undefined is a fresh run,
   * which is every call that is not a continuation.
   */
  // --resume で続きを実行するレポート。
  // インストールとビルドの結果はそのまま再利用する。
  // 残り時間の都合で短縮された期限に達して打ち切られたスイートを先に実行し、その暫定結果を差し替える。
  // その後に前回実行できなかったスイートへ進む。
  // undefined なら新規実行であり、継続以外の呼び出しはすべてこれに当たる。
  previous?: BuildTestReport;
  /**
   * Optional override for checking whether dependency installation is complete
   * inside the execution environment. Used by the microVM bridge so install
   * verification checks the guest-side workspace marker instead of the host
   * worktree (which is never mounted read-write into the guest).
   */
  // 実行環境内で依存関係のインストールが完了したかを調べる処理を、必要に応じて差し替える。
  // microVM ブリッジでは、ゲストに読み書き可能な形でマウントされないホストのワークツリーではなく、ゲスト側のワークスペースのマーカーを確認する。
  installComplete?: () => boolean;
  /**
   * `kind` decides the containment policy when the reviewed repository's
   * commands run sandboxed (#9556): only an install is given the network.
   * Optional, and it defaults to the RESTRICTIVE side, so an adapter that
   * does not pass it cannot silently grant egress.
   */
  // サンドボックス内でレビュー対象のコマンドを実行するとき、kind で隔離方針を決める（#9556）。
  // ネットワークを利用できるのはインストール時だけ。
  // kind を省略したアダプターが意図せず外部通信を許可しないよう、既定では制限を適用する。
  exec: (
    command: string,
    cwd: string,
    timeoutMs: number,
    kind?: CommandKind,
  ) => CommandResult;
}

export interface ReviewToolchainAdapter {
  applies(root: string): boolean;
  run(args: ToolchainRunArgs): BuildTestReport;
}

export interface ToolchainSelection {
  /** The single adapter that applies, or null when zero or several do. */
  // 適用できるアダプターが 1 つならそれを、該当なしまたは複数なら null を返す。
  adapter: ReviewToolchainAdapter | null;
  /**
   * Every adapter whose applies() held — walked once here, reused by the
   * caller for the ambiguity note instead of re-walking the trees.
   */
  // applies() が成立したすべてのアダプター。
  // ここで一度だけ調べ、呼び出し側は適用候補が複数ある旨の説明に結果を再利用し、ディレクトリをたどり直さずに済む。
  applicable: readonly ReviewToolchainAdapter[];
}

export function selectToolchainAdapter(
  root: string,
  adapters: readonly ReviewToolchainAdapter[],
): ToolchainSelection {
  const applicable = adapters.filter((adapter) => adapter.applies(root));
  return {
    adapter: applicable.length === 1 ? applicable[0] : null,
    applicable,
  };
}
