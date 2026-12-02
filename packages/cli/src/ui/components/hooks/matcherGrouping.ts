/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: フック管理ダイアログ用に、フック設定をマッチャー単位のグループへまとめる補助関数群。
// - 主な利用元: HooksManagementDialog.tsx（fetchHooksData() での追加、キー処理・選択計算での平坦化）、
//   HookEventHandlerListStep.tsx（平坦化）。
// - 構造: イベント（HookEventDisplayInfo）→ マッチャーグループ（matcherGroups）→ フック設定（configs）。
import type { HookConfigDisplayInfo, HookEventDisplayInfo } from './types.js';

// 【補足】マッチャー文字列を正規化する。未指定・空白のみの場合は「すべてに一致」を表す '*' とみなす。
// `matcher?.trim()` はオプショナルチェーン: matcher が undefined なら trim を呼ばず undefined を返す。
export function normalizeMatcher(matcher?: string): string {
  const trimmed = matcher?.trim();
  return trimmed ? trimmed : '*';
}

// 【補足】フック設定 1 件を、イベント情報 hookInfo の該当マッチャーグループに追加する（hookInfo を直接書き換える）。
// - groupByMatcher=false（マッチャー非対応イベント）の場合は、マッチャー指定を無視して全件を '*' グループに入れる
// - 同じマッチャーのグループが無ければ新規作成し、あれば追加する
// - sequential（順次実行）はグループ内に 1 件でも true があればグループ全体を true にする
// - 追加する設定にも正規化済みの matcher / sequential を書き込んだコピーを使う（元オブジェクトは変更しない）
export function addConfigToMatcherGroup(
  hookInfo: HookEventDisplayInfo,
  matcher: string | undefined,
  sequential: boolean | undefined,
  configInfo: HookConfigDisplayInfo,
  groupByMatcher = true,
): void {
  const normalizedMatcher = groupByMatcher ? normalizeMatcher(matcher) : '*';
  const normalizedSequential = sequential ?? false;
  const normalizedConfig: HookConfigDisplayInfo = {
    ...configInfo,
    matcher: normalizedMatcher,
    sequential: normalizedSequential,
  };

  let group = hookInfo.matcherGroups.find(
    (candidate) => candidate.matcher === normalizedMatcher,
  );
  if (!group) {
    group = {
      matcher: normalizedMatcher,
      sequential: normalizedSequential,
      configs: [],
    };
    hookInfo.matcherGroups.push(group);
  } else if (normalizedSequential) {
    group.sequential = true;
  }

  group.configs.push(normalizedConfig);
}

// 【補足】全マッチャーグループのフック設定を 1 つの配列に平坦化する（flatMap は Java の Stream#flatMap に相当）。
// マッチャー非対応イベントでの一覧表示・選択インデックスの解釈に使う。
export function getAllConfigs(
  hookInfo: HookEventDisplayInfo,
): HookConfigDisplayInfo[] {
  return hookInfo.matcherGroups.flatMap((group) => group.configs);
}
