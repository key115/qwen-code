/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 判定用的配置快照与两个操作：mergeSnapshot（叠盖单次覆盖）、configDiffers（逐字段
// 按引用比较）。逐字段是为了：叠盖只钉住给了的字段；比较能识别「改的字段恰好被钉住」。
//
// 日本語
// 判定に使う設定のスナップショットと、2 つの操作: mergeSnapshot（1 回分の上書きを重ねる）と
// configDiffers（フィールドごとに参照で比較する）。フィールドごとにしているのは、重ね合わせでは
// 指定されたフィールドだけを固定（pin）でき、比較では「変更されたフィールドがちょうど固定されている」
// ケースを識別できるようにするため。
//
// 【補足】このファイルの役割: manager/tool-check.ts が権限判定 1 回分の「その時点の設定」を作り、
// 確認ダイアログ表示中に設定（モード・ルール等）が変わったかを検出して再チェックするために使う。
// 例: ダイアログ表示中にユーザーが yolo モードへ切り替えた → configDiffers が true → 再判定 → allow で自動決着。

import type {
  PermissionMode,
  PermissionRules,
  PermissionRulesBySource,
  PreToolUseHookVerdict,
} from './types/decision.js';
import type { CheckPermissionOptions } from './types/options.js';

// 【補足】権限判定に影響する設定値一式。toolCheckVersion はチェッカー表が差し替わるたびに増える番号。
export interface ConfigSnapshot {
  permissionMode: PermissionMode;
  rules: PermissionRules;
  cwd: string;
  additionalDirectories: string[];
  toolCheckVersion: number;
  // 只来自单次调用覆盖，对象状态从不持有。
  // 1 回の呼び出しの上書きからだけ来る値で、オブジェクトの状態としては決して保持しない。
  preToolUseHookVerdict?: PreToolUseHookVerdict;
}

// 叠加结果缓存：configDiffers 按引用比较，同一对输入必须返回同一个对象，
// 否则无关的配置变更会误触发重跑。
// 重ね合わせ結果のキャッシュ: configDiffers は参照で比較するので、同じ入力の組には同じオブジェクトを返す必要がある。
// そうしないと、無関係な設定変更で誤って再実行が起きてしまう。
// 【補足】WeakMap はキーのオブジェクトが不要になれば GC で自動的にエントリも消える Map（Java の WeakHashMap に相当）。
// base → (overlay → 結果) の 2 段構造で、組み合わせごとに結果を覚えている。
const overlayCache = new WeakMap<
  PermissionRules,
  WeakMap<PermissionRules, PermissionRules>
>();

// 【補足】出所（source: user/project/session 等）ごとのルール配列を連結する。
function mergeBucket(
  base: PermissionRulesBySource,
  overlay: PermissionRulesBySource,
): PermissionRulesBySource {
  const merged: PermissionRulesBySource = { ...base };
  for (const source of Object.keys(overlay)) {
    const key = source as keyof PermissionRulesBySource;
    const patterns = overlay[key];
    if (!patterns || patterns.length === 0) continue;
    const existing = merged[key];
    merged[key] = existing ? [...existing, ...patterns] : [...patterns];
  }
  return merged;
}

export function mergeRuleOverlay(
  base: PermissionRules,
  overlay: PermissionRules,
): PermissionRules {
  let byOverlay = overlayCache.get(base);
  if (byOverlay === undefined) {
    byOverlay = new WeakMap();
    overlayCache.set(base, byOverlay);
  }
  const cached = byOverlay.get(overlay);
  if (cached !== undefined) {
    return cached;
  }
  const merged: PermissionRules = {
    allow: mergeBucket(base.allow, overlay.allow),
    deny: mergeBucket(base.deny, overlay.deny),
    ask: mergeBucket(base.ask, overlay.ask),
  };
  byOverlay.set(overlay, merged);
  return merged;
}

// override 给了的字段盖住 live，没给的保留 live（后续改动下次合并仍可见）。
// override で指定されたフィールドは live（現在の設定）を上書きし、指定されないフィールドは live のまま
// （後で変更されても、次回のマージでその変更が見える）。
export function mergeSnapshot<TReason>(
  live: ConfigSnapshot,
  override: CheckPermissionOptions<TReason> | undefined,
): ConfigSnapshot {
  if (override === undefined) {
    return live;
  }

  const merged: ConfigSnapshot = {
    permissionMode: live.permissionMode,
    rules: live.rules,
    cwd: live.cwd,
    additionalDirectories: live.additionalDirectories,
    toolCheckVersion: live.toolCheckVersion,
    preToolUseHookVerdict: live.preToolUseHookVerdict,
  };

  if (override.permissionMode !== undefined) {
    merged.permissionMode = override.permissionMode;
  }
  if (override.rules !== undefined) {
    // rules 整体替换 = 钉住；additionalRules 叠加不钉住，弹窗期间的规则编辑仍触发重查。
    // rules の丸ごと置き換え＝固定（pin）。additionalRules は重ねるだけで固定しないので、
    // ダイアログ表示中のルール編集は引き続き再チェックを引き起こす。
    merged.rules = override.rules;
  } else if (override.additionalRules !== undefined) {
    merged.rules = mergeRuleOverlay(live.rules, override.additionalRules);
  }
  if (override.cwd !== undefined) {
    merged.cwd = override.cwd;
  }
  if (override.additionalDirectories !== undefined) {
    merged.additionalDirectories = override.additionalDirectories;
  }
  if (override.preToolUseHookVerdict !== undefined) {
    // 调用级裁决钉住整个调用，重跑携带同一份。
    // 呼び出し単位の裁定は呼び出し全体で固定され、再実行でも同じものを持ち回る。
    merged.preToolUseHookVerdict = override.preToolUseHookVerdict;
  }

  return merged;
}

// setter 都是整体替换，引用变了就是变了，无需深比较。
// setter はどれも丸ごと置き換えなので、参照が変われば変更されたとみなせ、深い比較は不要。
// 【補足】`!==` はオブジェクトでは参照比較（Java の != と同じ）。中身の比較（equals）はしない。
export function configDiffers(
  a: ConfigSnapshot,
  b: ConfigSnapshot,
): boolean {
  if (a.permissionMode !== b.permissionMode) {
    return true;
  }
  if (a.rules !== b.rules) {
    return true;
  }
  if (a.cwd !== b.cwd) {
    return true;
  }
  if (a.additionalDirectories !== b.additionalDirectories) {
    return true;
  }
  if (a.toolCheckVersion !== b.toolCheckVersion) {
    return true;
  }
  if (a.preToolUseHookVerdict !== b.preToolUseHookVerdict) {
    return true;
  }
  return false;
}
