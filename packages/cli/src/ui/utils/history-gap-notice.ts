/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

import type { HistoryGap } from '@qwen-code/qwen-code-core';
import { t } from '../../i18n/index.js';

// 【補足】このファイルの役割: セッション記録の「欠落（history gap）」をユーザーに知らせるための
// 文言生成と索引作成。セッションの JSONL 記録が保存中断等で一部失われた場合に、
// 再開（/resume）時の画面や ACP（IDE 連携）のリプレイで区切り線と警告を出すのに使われる。
// 呼び出し元: packages/cli/src/ui/utils/resumeHistoryUtils.ts、
// packages/cli/src/acp-integration/session/history-replayer.ts。

/**
 * Localized, user-facing notice for a detected history gap — an earlier segment
 * of the session was physically lost (storage interruption) and could not be
 * recovered. Shown at the top of the reachable history. Shared by the terminal
 * `/resume` divider and the ACP replay notice so both surfaces read identically
 * and go through the i18n path.
 *
 * 日本語
 * 検出された履歴の欠落について、ローカライズ済みのユーザー向け通知文を返す。欠落とは、
 * セッションの以前の部分が物理的に失われ（保存の中断）、復元できなかったことを指す。
 * 到達可能な履歴の先頭に表示される。端末の `/resume` の区切り線と ACP のリプレイ通知の両方で
 * 共有し、どちらも同じ文言で i18n（多言語化）の経路を通るようにしている。
 * 【補足】引数 `_gap` は現状未使用（先頭の `_` は未使用であることを示す慣例）。将来、欠落の詳細を
 * 文言に含める余地を残したシグネチャと思われる【推測】。
 */
export function formatHistoryGapNotice(_gap: HistoryGap): string {
  return t(
    '⚠️ History gap: earlier conversation was lost before this point (storage interruption) and could not be recovered.',
  );
}

/**
 * Indexes detected history gaps by the uuid of the child record each one
 * precedes, so a replay/render loop can O(1) test whether a divider belongs
 * before a given record. Shared by the terminal `/resume` builder and the ACP
 * replayer so both surfaces key the divider off the same field.
 *
 * 日本語
 * 検出された履歴の欠落を、それぞれの直後にある子レコードの uuid で索引付けする。これにより
 * リプレイ/描画ループは、あるレコードの前に区切り線を入れるべきかを O(1) で判定できる。
 * 端末の `/resume` の構築処理と ACP のリプレイヤーで共有し、両者が同じフィールドをキーにするようにしている。
 */
export function indexGapsByChild(
  gaps: readonly HistoryGap[] | undefined,
): Map<string, HistoryGap> {
  const byChild = new Map<string, HistoryGap>();
  for (const gap of gaps ?? []) {
    byChild.set(gap.childUuid, gap);
  }
  return byChild;
}
