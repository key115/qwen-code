/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonBackgroundTurn } from '@qwen-code/sdk/daemon';

/**
 * Browser-safe runtime parser matching `parseDaemonBackgroundTurn` in
 * `@qwen-code/sdk/daemon` so shared message components do not pull daemon
 * runtime code into the managed-host bundle.
 *
 * 日本語
 * `@qwen-code/sdk/daemon` の `parseDaemonBackgroundTurn` と同じ判定をする、ブラウザで安全に使える
 * 実行時パーサー。共有のメッセージコンポーネントがデーモンのランタイムコードを
 * managed-host 用バンドルへ引き込まないよう、ここに複製している。
 *
 * 【補足】バックグラウンドターン: サブエージェント・モニター・シェル・ワークフロー・peer など、
 * メインの会話とは別に裏で動くタスクのターン情報。
 * サーバーから来た値（unknown）を検査し、必須項目（turnId, taskId, kind, startedAt）の型と値、
 * 任意項目（toolUseId, sourceTurnId, label）が文字列であることを確認できたときだけ
 * DaemonBackgroundTurn として返す。不正なら undefined（例外は投げない）。
 * TypeScript の型はコンパイル時にしか存在しないため、外部データはこうして実行時に検証する。
 * 主な呼び出し元: components/messages/SystemMessage.tsx。
 */
export function parseBackgroundTurn(
  value: unknown,
): DaemonBackgroundTurn | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  if (
    typeof record['turnId'] !== 'string' ||
    !record['turnId'] ||
    typeof record['taskId'] !== 'string' ||
    !record['taskId'] ||
    (record['kind'] !== 'agent' &&
      record['kind'] !== 'monitor' &&
      record['kind'] !== 'shell' &&
      record['kind'] !== 'workflow' &&
      record['kind'] !== 'peer') ||
    typeof record['startedAt'] !== 'number' ||
    !Number.isFinite(record['startedAt']) ||
    record['startedAt'] < 0 ||
    ['toolUseId', 'sourceTurnId', 'label'].some(
      (key) => record[key] !== undefined && typeof record[key] !== 'string',
    )
  ) {
    return undefined;
  }
  return value as DaemonBackgroundTurn;
}
