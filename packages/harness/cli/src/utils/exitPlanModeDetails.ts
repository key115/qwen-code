/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import {
  EXIT_PLAN_MODE_TOOL_NAME,
  runLogger,
  type SerializableConfirmationDetails,
} from '@qwen-code/core';

// 【補足】このファイルの役割: プランモード（コードを変更せず計画だけ立てるモード）の終了確認
// （exit_plan_mode ツールの承認要求）に、計画ファイルの本文 planContent を埋め込む。
// core 側の確認詳細にはファイルパス planPath しか入っていないことがあるが、SDK/リモートの
// クライアントはローカルファイルを読めないため、送信前にここで本文を読み込んで添付する。
// 主な呼び出し元: ui/session/localTuiSessionAdapter.ts。
// 処理: exit_plan_mode 以外・既に本文あり・パスなし → そのまま返す。読めたら planContent を足した
// コピーを返す。読み込み失敗はデバッグログに残すだけで元の details を返す（承認フロー自体は止めない）。
// 型引数 `T extends ... | undefined` により、渡した型と同じ型で返る（呼び出し側でキャスト不要）。
export function withExitPlanContent<
  T extends SerializableConfirmationDetails | undefined,
>(details: T, source = 'cli'): T {
  if (
    !details ||
    typeof details !== 'object' ||
    !('type' in details) ||
    details.type !== EXIT_PLAN_MODE_TOOL_NAME
  ) {
    return details;
  }

  const existingPlanContent = getExitPlanContent(details);
  if (existingPlanContent !== undefined) {
    return details;
  }

  const planPath = (details as { planPath?: unknown }).planPath;
  if (typeof planPath !== 'string' || planPath.length === 0) {
    return details;
  }

  try {
    const planContent = readFileSync(planPath, 'utf8').trim();
    if (!planContent) {
      return details;
    }

    return {
      ...details,
      planContent,
    } as T;
  } catch (error) {
    runLogger.debug(
      `[${source}] Failed to read exit plan content for control_request: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return details;
  }
}

// 【補足】details が exit_plan_mode の確認で、空でない planContent を既に持っていればそれを返す。
function getExitPlanContent(
  details: SerializableConfirmationDetails | { title?: string } | undefined,
): string | undefined {
  if (
    !details ||
    typeof details !== 'object' ||
    !('type' in details) ||
    details.type !== EXIT_PLAN_MODE_TOOL_NAME
  ) {
    return undefined;
  }

  const planContent = (details as { planContent?: unknown }).planContent;
  return typeof planContent === 'string' && planContent.length > 0
    ? planContent
    : undefined;
}
