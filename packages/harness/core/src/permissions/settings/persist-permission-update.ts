/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Writing a remembered permission change to disk, and reporting that it happened.
 *
 * This is the persistence half of what an ask handler does when the user picks
 * "always allow": the handler double-writes — the host settings file through
 * here, and the live rule set through the module's own setters. The module never
 * touches settings files and this file never judges a call; keeping the two apart
 * is what lets a choice be remembered without the decision engine knowing
 * anything about disks.
 *
 * The transient destinations have nothing to persist, which is what
 * `supportsPersistence` answers.
 *
 * 日本語
 * 記憶すべき権限変更をディスクに書き込み、それが行われたことを報告する。
 *
 * これは、ユーザーが「常に許可（always allow）」を選んだときに ask ハンドラが行う処理のうち
 * 「永続化」の半分にあたる。ハンドラは二重に書き込む — ホストの設定ファイルにはここを通して、
 * 実行中のルール集合にはモジュール自身のセッター経由で。モジュールは設定ファイルに一切触れず、
 * このファイルは呼び出しの可否を判定しない。両者を分けておくことで、判定エンジンがディスクに
 * ついて何も知らなくても選択を記憶できる。
 *
 * 一時的な保存先（session など）には永続化するものがない。それを答えるのが `supportsPersistence`。
 */

// 【補足】このファイルの役割（4 つの部分）:
//   1. ルール抽出: extractRules() / hasRules()
//   2. 永続化: persistPermissionUpdate(s)() — permissionsLoader.ts の addPermissionRulesToSettings() で書き込む
//   3. メモリ上のルールへの適用: applyUpdatesToRules()（純粋関数）/ applyUpdatesToModule()
//   4. 承認スコープ → 更新内容の変換: updatesForApprovalScope()
// 主な呼び出し元: packages/harness/core/src/permissions/ask-handler/ask-handler.ts（承認時の記憶）、
// packages/harness/cli/src/ui/components/permissions/usePermissionRules.ts（ルール管理 UI）。

import type {
  PermissionUpdate,
  PermissionUpdateDestination,
} from '../../tools/tool-checkers/checker-reasons.js';
import type {
  PermissionBehavior,
  PermissionMode,
  PermissionRules,
  PermissionRuleValue,
} from '../manager/decision/index.js';
import { permissionRuleValueToString } from '../manager/decision/index.js';
import {
  addPermissionRulesToSettings,
  type EditableSettingSource,
  type SettingsWriter,
} from './permissionsLoader.js';

// ============================================================================
// Rule Extraction
// ============================================================================
// ルールの抽出

/**
 * Extracts all rule values from a list of permission updates.
 * Only considers 'addRules' updates — other update types are skipped.
 *
 * 日本語
 * 権限更新の一覧からルール値をすべて取り出す。
 * 'addRules' の更新だけを対象とし、他の種類はスキップする。
 * 【補足】flatMap は各要素を配列に変換して 1 段平坦化する（Java Stream の flatMap と同じ）。
 */
export function extractRules(
  updates: PermissionUpdate[] | undefined,
): PermissionRuleValue[] {
  if (!updates) return [];

  return updates.flatMap((update) => {
    switch (update.type) {
      case 'addRules':
        return update.rules;
      default:
        return [];
    }
  });
}

/**
 * Returns whether any of the updates contain permission rules.
 *
 * 日本語
 * 更新のいずれかが権限ルールを含むかどうかを返す。
 */
export function hasRules(updates: PermissionUpdate[] | undefined): boolean {
  if (!updates) return false;
  return updates.some(
    (update) => update.type === 'addRules' && update.rules.length > 0,
  );
}

// ============================================================================
// Persistence Helpers
// ============================================================================
// 永続化ヘルパー

/**
 * Destinations that support writing to disk (settings files).
 * Session and CLI arg rules are transient and cannot be persisted.
 *
 * 日本語
 * ディスク（設定ファイル）への書き込みに対応する保存先。
 * セッションや CLI 引数のルールは一時的なもので永続化できない。
 */
export type PersistableDestination =
  | 'localSettings'
  | 'userSettings'
  | 'projectSettings';

/**
 * Type guard: returns true if the destination supports persistence to disk.
 *
 * 日本語
 * 型ガード: 保存先がディスクへの永続化に対応していれば true を返す。
 */
export function supportsPersistence(
  destination: PermissionUpdateDestination,
): destination is PersistableDestination {
  return (
    destination === 'localSettings' ||
    destination === 'userSettings' ||
    destination === 'projectSettings'
  );
}

/**
 * Persists a single permission update to the appropriate settings source.
 *
 * For 'addRules' updates to editable destinations, this writes the rules
 * to the settings JSON file via the provided SettingsWriter.
 * For 'session' destination or non-rule updates, only in-memory context
 * transformation is needed (handled by applyPermissionUpdate).
 *
 * 日本語
 * 1 つの権限更新を適切な設定ソースに永続化する。
 *
 * 編集可能な保存先への 'addRules' 更新は、渡された SettingsWriter を通して設定 JSON ファイルに書き込む。
 * 'session' の保存先やルール以外の更新は、メモリ上の変換だけで足りる（applyPermissionUpdate が担当）。
 * 【補足】戻り値: 書き込み失敗時のみ false、それ以外は undefined（void）。
 * 【注意: 実装との差異】'replaceRules' も addPermissionRulesToSettings() で処理しているため、
 * ディスク上では既存ルールの「置き換え」ではなく「追加（重複除去）」になる。
 *
 * @param update The permission update to persist （永続化する権限更新）
 * @param writer Optional SettingsWriter for disk I/O. When absent, persistence is skipped. （ディスク I/O 用の SettingsWriter。省略時は永続化をスキップ）
 */
export function persistPermissionUpdate(
  update: PermissionUpdate,
  writer?: SettingsWriter,
): boolean | void {
  if (!supportsPersistence(update.destination) || !writer) {
    return;
  }

  const destination = update.destination as EditableSettingSource;

  switch (update.type) {
    case 'addRules':
    case 'replaceRules':
      if (
        !addPermissionRulesToSettings(
          {
            ruleValues: update.rules,
            ruleBehavior: update.behavior,
          },
          destination,
          writer,
        )
      )
        return false;
      break;

    case 'removeRules':
      // Remove rules persistence: read existing rules, filter out the ones to remove,
      // then write the filtered set back via replaceRules semantics.
      // For now, removeRules persistence is handled at the in-memory layer
      // (applyPermissionUpdate). Disk persistence requires reading the current
      // settings file, which is not yet supported by the SettingsWriter interface.
      //
      // ルール削除の永続化: 既存ルールを読み、削除対象を除外し、replaceRules と同じ意味で書き戻す。
      // 現時点では removeRules の永続化はメモリ層（applyPermissionUpdate）で扱う。ディスクへの
      // 永続化には現在の設定ファイルの読み込みが必要だが、SettingsWriter インターフェースは
      // まだそれに対応していない。
      // 【補足】【推測】現在の SettingsWriter には mutateSettingsForSource（読み込み込みの更新）が
      // あるため、この説明は古い可能性がある。ルール削除は permissionsLoader.ts の
      // deletePermissionRuleFromSettings() が別途担っている。
      break;

    case 'setMode':
      // setMode persistence: write the mode to the settings file.
      // Requires SettingsWriter support for mode changes — currently handled
      // at the in-memory layer (applyPermissionUpdate).
      // モード設定の永続化: モードを設定ファイルに書き込む。SettingsWriter のモード変更対応が
      // 必要で、現時点ではメモリ層（applyPermissionUpdate）で扱う。
      break;

    case 'addDirectories':
    case 'removeDirectories':
      // Directory persistence: write/remove directories in settings.
      // Currently handled at the in-memory layer (applyPermissionUpdate).
      // ディレクトリの永続化: 設定にディレクトリを追加/削除する。現時点ではメモリ層で扱う。
      break;

    default:
      break;
  }
}

/**
 * Persists multiple permission updates, batching writes by destination and behavior
 * to minimize file I/O.
 *
 * 日本語
 * 複数の権限更新を永続化する。ファイル I/O を減らすため、保存先と振る舞いごとに書き込みをまとめる。
 * 【補足】例: [addRules(local, allow, A), addRules(local, allow, B)] は
 * キー "localSettings:allow" の 1 バッチになり、ファイル書き込みは 1 回で済む。
 * 書き込み失敗は戻り値で報告されない（握りつぶされる）点に注意。
 *
 * @param updates The permission updates to persist （永続化する権限更新の一覧）
 * @param writer Optional SettingsWriter for disk I/O （ディスク I/O 用の SettingsWriter。省略可）
 */
export function persistPermissionUpdates(
  updates: PermissionUpdate[],
  writer?: SettingsWriter,
): void {
  if (!writer) return;

  // Group rules by (destination, behavior) to batch writes
  // 書き込みをまとめるため、(保存先, 振る舞い) の組でルールをグループ化する
  const batches = new Map<
    string,
    {
      destination: EditableSettingSource;
      behavior: PermissionBehavior;
      rules: PermissionRuleValue[];
    }
  >();

  for (const update of updates) {
    if (!supportsPersistence(update.destination)) continue;

    const destination = update.destination as EditableSettingSource;

    switch (update.type) {
      case 'addRules':
      case 'replaceRules': {
        const key = `${destination}:${update.behavior}`;
        const batch = batches.get(key);
        if (batch) {
          batch.rules.push(...update.rules);
        } else {
          batches.set(key, {
            destination,
            behavior: update.behavior,
            rules: [...update.rules],
          });
        }
        break;
      }
      case 'removeRules':
      case 'setMode':
      case 'addDirectories':
      case 'removeDirectories':
        // These types are persisted individually via persistPermissionUpdate
        // これらの種類は persistPermissionUpdate で個別に永続化する
        persistPermissionUpdate(update, writer);
        break;
      default:
        break;
    }
  }

  for (const { destination, behavior, rules } of batches.values()) {
    addPermissionRulesToSettings(
      { ruleValues: rules, ruleBehavior: behavior },
      destination,
      writer,
    );
  }
}

// ============================================================================
// Applying updates to the live rule set
// ============================================================================
// 実行中のルール集合への更新の適用

/**
 * Fold a batch of updates into a rule set and return the result.
 *
 * The module has setters, not an update language, because "add these rules" and
 * "stop asking about this directory" are host vocabulary. This translates the
 * one into the other. It is pure: the caller decides whether to hand the result
 * to `setRules` / `setPermissionMode`, and whether to persist it as well.
 *
 * `setMode` and the directory updates are not rule changes, so they are reported
 * back separately rather than folded in — the caller applies those through their
 * own setters.
 *
 * 日本語
 * 一連の更新をルール集合に畳み込み（fold）、結果を返す。
 *
 * モジュールが持つのはセッターであって更新用の言語ではない。「これらのルールを追加」や
 * 「このディレクトリについて確認しない」はホスト側の語彙だからだ。この関数は前者を後者に翻訳する。
 * 純粋関数なので、結果を `setRules` / `setPermissionMode` に渡すか、永続化もするかは呼び出し側が決める。
 *
 * `setMode` とディレクトリ更新はルール変更ではないので、畳み込まずに別途返す。
 * 呼び出し側がそれぞれのセッターで適用する。
 * 【補足】allow/deny/ask の各オブジェクトはスプレッドでシャローコピーしてから変更するので、
 * 引数の rules 自体は書き換えない（イミュータブルな更新）。
 */
export function applyUpdatesToRules(
  rules: PermissionRules,
  updates: PermissionUpdate[],
): {
  rules: PermissionRules;
  mode?: PermissionMode;
  addedDirectories: string[];
  removedDirectories: string[];
} {
  const next: PermissionRules = {
    allow: { ...rules.allow },
    deny: { ...rules.deny },
    ask: { ...rules.ask },
  };
  let mode: PermissionMode | undefined;
  const addedDirectories: string[] = [];
  const removedDirectories: string[] = [];

  for (const update of updates) {
    switch (update.type) {
      case 'addRules': {
        const bucket = next[update.behavior];
        const strings = update.rules.map(permissionRuleValueToString);
        bucket[update.destination] = [
          ...(bucket[update.destination] ?? []),
          ...strings,
        ];
        break;
      }
      case 'replaceRules': {
        const bucket = next[update.behavior];
        bucket[update.destination] = update.rules.map(
          permissionRuleValueToString,
        );
        break;
      }
      case 'removeRules': {
        const bucket = next[update.behavior];
        const doomed = new Set(update.rules.map(permissionRuleValueToString));
        bucket[update.destination] = (bucket[update.destination] ?? []).filter(
          (rule) => !doomed.has(rule),
        );
        break;
      }
      case 'setMode':
        mode = update.mode;
        break;
      case 'addDirectories':
        addedDirectories.push(...update.directories);
        break;
      case 'removeDirectories':
        removedDirectories.push(...update.directories);
        break;
      default:
        break;
    }
  }

  return { rules: next, mode, addedDirectories, removedDirectories };
}

/** Rules and additional-directory access shared by permission stores. （権限ストアが共通で持つ、ルールと追加ディレクトリへのアクセス口） */
export interface PermissionRuleStore {
  getRules(): PermissionRules;
  setRules(rules: PermissionRules): void;
  getAdditionalDirectories(): string[];
  setAdditionalDirectories(dirs: string[]): void;
}

/**
 * Apply updates to a live rule store. The mode is returned, not applied:
 * callers must route it through Config so entering/leaving Auto can strip and
 * restore allow rules.
 *
 * 日本語
 * 実行中のルールストアに更新を適用する。モードは適用せずに返すだけ: Auto モードへの出入りで
 * allow ルールを一時的に外したり戻したりできるよう、呼び出し側は Config 経由でモードを設定すること。
 * 【補足】追加ディレクトリは「削除 → 既存を残す → 重複しない追加分を末尾に」の順で再構成する。
 * 呼び出し元: packages/harness/cli/src/ui/components/permissions/usePermissionRules.ts
 */
export function applyUpdatesToModule(
  permission: PermissionRuleStore,
  updates: PermissionUpdate[],
): { mode?: PermissionMode } {
  const result = applyUpdatesToRules(permission.getRules(), updates);
  permission.setRules(result.rules);

  if (
    result.addedDirectories.length > 0 ||
    result.removedDirectories.length > 0
  ) {
    const removed = new Set(result.removedDirectories);
    const kept = permission
      .getAdditionalDirectories()
      .filter((dir) => !removed.has(dir));
    const seen = new Set(kept);
    permission.setAdditionalDirectories([
      ...kept,
      ...result.addedDirectories.filter((dir) => !seen.has(dir)),
    ]);
  }

  return result.mode ? { mode: result.mode } : {};
}

// ============================================================================
// What a prompt option means
// ============================================================================
// 確認プロンプトの各選択肢の意味

/**
 * The rule changes an approval scope implies.
 *
 * A prompt offers "allow once", "allow for this session", "always allow", and the
 * difference between the last two is only *where* the rule is written. The
 * suggestions come from the tool check, which knows what rule would cover this
 * call; the scope comes from the user, who knows how long they mean it for.
 *
 * `undefined` means "grant nothing" — once-only and cancel change no rules.
 *
 * 日本語
 * 承認スコープが意味するルール変更を返す。
 *
 * プロンプトは「今回だけ許可」「このセッション中は許可」「常に許可」を提示するが、後の 2 つの違いは
 * ルールを「どこに」書くかだけである。提案（suggestions）はツールのチェック処理から来る（どんな
 * ルールならこの呼び出しをカバーできるかを知っている）。スコープはユーザーから来る（どれだけの
 * 期間その許可を有効にしたいかを知っている）。
 *
 * `undefined` は「何も付与しない」を意味する — 今回だけ・キャンセルはルールを変更しない。
 * 【補足】変換例:
 *   - 'session': すべての提案の destination を 'session' に置き換え（メモリ上のみ）
 *   - 'persist': destination が 'session' の提案だけ 'localSettings' に置き換え（ファイルに保存）
 * 呼び出し元: packages/harness/core/src/permissions/ask-handler/ask-handler.ts
 */
export function updatesForApprovalScope(
  scope: 'once' | 'session' | 'persist' | 'cancel',
  suggestions: PermissionUpdate[] | undefined,
): PermissionUpdate[] | undefined {
  if (scope === 'once' || scope === 'cancel') {
    return undefined;
  }

  if (!suggestions || suggestions.length === 0) {
    return undefined;
  }

  if (scope === 'persist') {
    // A suggestion that defaults to `session` would be dropped by the persister,
    // so "always" has to name a real file to write to.
    // `session` が既定の提案は永続化処理で捨てられてしまうので、「常に」の場合は実在の書き込み先ファイルを指定する必要がある。
    return suggestions.map((suggestion) =>
      suggestion.destination === 'session'
        ? { ...suggestion, destination: 'localSettings' as const }
        : suggestion,
    );
  }

  return suggestions.map((suggestion) => ({
    ...suggestion,
    destination: 'session' as const,
  }));
}
