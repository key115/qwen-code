/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 *
 * Skills enable/disable dialog (`/skills`).
 *
 * Two key invariants worth knowing before editing:
 *
 *   1. MultiSelect renders only workspace-toggleable skills. Locked skills
 *      use remaining rows in a read-only section, with a
 *      count for hidden matches, so the editable list contains only skills
 *      whose workspace activation can be changed.
 *
 *   2. Saving preserves existing workspace declarations for locked skills.
 *      Locked rows cannot be toggled here, so their `skills.enabled` and
 *      `skills.disabled` entries are left unchanged; no new entries are
 *      added for them.
 */

// 【補足】上のヘッダー内の説明の訳:
// スキルの有効化/無効化ダイアログ（`/skills`）。
// 編集前に知っておくべき 2 つの不変条件（invariant）:
//   1. MultiSelect にはワークスペースで切り替え可能なスキルだけを描画する。ロックされたスキルは
//      残りの行を使った読み取り専用セクションに表示し、表示しきれない一致件数はカウントで示す。
//      これにより編集可能な一覧には、ワークスペースでの有効化状態を変更できるスキルだけが並ぶ。
//   2. 保存時、ロックされたスキルについての既存のワークスペース宣言は保持する。ロック行はここで
//      トグルできないため、`skills.enabled` / `skills.disabled` の既存項目は変更せず、新しい項目も追加しない。
//
// 【補足】このファイルの役割:
// - `/skills` スラッシュコマンドで開く Ink（React ベースの TUI ライブラリ）製ダイアログ。
//   DialogManager.tsx が uiState.isSkillsManagerDialogOpen のときにこのコンポーネントを描画する。
// - SkillManager（packages/core）から一覧を読み込み、スペースで有効/無効を切り替え、
//   Esc で自動保存して閉じ、Enter で `/スキル名` を入力欄に流し込む（送信はしない）。
// - 保存先はワークスペーススコープの settings.json（`skills.disabled` / `skills.enabled`）で、
//   差分計算は config/skill-settings.ts の computeWorkspaceSkillListUpdates() に委譲する。
// - ロック判定（上位スコープで無効化されているか）は同ファイルの buildHigherDisabled() が担い、
//   デーモン側（serve/run-qwen-serve.ts の skillToggleBlockForName 経由）と同じ判定を共有する。

import type React from 'react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Box, Text } from 'ink';
import type {
  Config,
  SkillConfig,
  SkillLevel,
} from '@qwen-code/qwen-code-core';
import type { LoadedSettings } from '../../../config/settings.js';
import { SettingScope } from '../../../config/settings.js';
import {
  buildHigherDisabled,
  computeWorkspaceSkillListUpdates,
  skillSettingStrings,
} from '../../../config/skill-settings.js';

import { t } from '../../../i18n/index.js';
import { MAX_EXTENSION_OWNER_LABEL_WIDTH } from '../../../services/commandMetadata.js';
import { skillOriginLabel } from '../../utils/skill-level-label.js';
import { truncateToWidth } from '../../utils/textUtils.js';
import type { UseHistoryManagerReturn } from '../../hooks/useHistoryManager.js';
import { useKeypress } from '../../hooks/useKeypress.js';
import { theme } from '../../semantic-colors.js';
import { MessageType } from '../../types.js';
import { MultiSelect, type MultiSelectItem } from '../shared/MultiSelect.js';

// The daemon's toggle routes consult the same lock decision through
// `skillToggleBlockForName`; the picker's tests pin the labels here.
// デーモンのトグル用ルートも `skillToggleBlockForName` 経由で同じロック判定を参照する。
// ピッカー（このダイアログ）のテストはここで再エクスポートしたものを使ってラベルを固定している。
export { buildHigherDisabled };

interface SkillsManagerDialogProps {
  settings: LoadedSettings;
  config: Config | null;
  addItem: UseHistoryManagerReturn['addItem'];
  onClose: () => void;
  reloadCommands: () => void | Promise<void>;
  /**
   * Called when the user picks a skill via Enter — the dialog closes and
   * the supplied text (e.g. `/skill-name`) is dropped into the chat input
   * buffer WITHOUT submitting. The user can review/edit and press Enter
   * themselves to send. Pending enable/disable toggles are saved first.
   *
   * 日本語
   * ユーザーが Enter でスキルを選んだときに呼ばれる。ダイアログは閉じ、渡されたテキスト
   * （例: `/skill-name`）がチャット入力バッファに「送信せずに」入る。ユーザーは内容を確認・編集し、
   * 自分で Enter を押して送信できる。保留中の有効/無効トグルは先に保存される。
   */
  setInputBuffer: (text: string) => void;
  availableTerminalHeight?: number;
}

interface SkillItemValue {
  name: string;
  description: string;
  level: SkillLevel;
  /**
   * Carried so `handlePick`'s lock guard can match a restriction against the
   * authored spelling too. A value without it is tested against the registry
   * identity only, so a row blocked solely by a legacy bare entry reads as
   * pickable.
   *
   * 日本語
   * `handlePick` のロック判定で、制限項目を定義時の名前（authored spelling）とも照合できるよう保持する。
   * これが無い値はレジストリ上の識別子（拡張機能の接頭辞付きの名前）だけで判定されるため、
   * 旧形式の接頭辞なし項目だけでブロックされている行が「選択可能」と誤判定されてしまう。
   */
  authoredName?: string;
}

/**
 * The row value passed by MultiSelect to the pick guard retains the authored
 * spelling used by lock lookups.
 *
 * 日本語
 * MultiSelect が選択ガード（handlePick）に渡す行の値。ロック判定で使う定義時の名前を保持する。
 * 【補足】SkillConfig 全体ではなく必要なフィールドだけを抜き出した値オブジェクトを作る。
 */
export function skillItemValue(skill: SkillConfig): SkillItemValue {
  return {
    name: skill.name,
    description: skill.description,
    level: skill.level,
    authoredName: skill.authoredName,
  };
}

// 【補足】一覧の並び順。project → user → extension → bundled の順に表示する（sortSkills で使用）。
// `Record<K, V>` は Java の `Map<K, V>` に近い型だが、キーがユニオン型 SkillLevel のすべてを
// 網羅していないとコンパイルエラーになる点が異なる。
const LEVEL_ORDER: Record<SkillLevel, number> = {
  project: 0,
  user: 1,
  extension: 2,
  bundled: 3,
};

const NAME_COLUMN = 24;
// Fixed non-list rows: border(2) + paddingY(2) + title(1) + subtitle(1)
// + search row(2) + list marginTop(1) + footer(2). The optional locked-skills
// block adds its heading, N rows, and a margin after actionable rows;
// these come from the remaining list budget.
//
// 日本語
// 一覧以外に固定で使う行数: 枠線(2) + 上下パディング(2) + タイトル(1) + サブタイトル(1)
// + 検索行(2) + 一覧の上マージン(1) + フッター(2)。任意で表示されるロック済みスキルのブロックは
// 見出し・N 行・選択可能行の後のマージンを追加するが、これらは一覧に残った行数の予算から割り当てる。
const SKILLS_DIALOG_FIXED_ROWS = 11;

/**
 * The locked row is clipped rather than wrapped (`wrap="truncate"`), so naming
 * the owner takes room out of the description: the owner's budget plus the
 * description's still fill the 60 columns the description used to occupy on
 * its own, which keeps the composed row no wider than the row already was.
 *
 * 日本語
 * ロック行は折り返さず切り詰める（`wrap="truncate"`）ため、所有者（拡張機能名など）を表示する分だけ
 * 説明文の幅が減る。所有者の幅と説明文の幅の合計は、以前説明文だけで使っていた 60 桁に収まり、
 * 組み立てた行が以前より広くならないようにしている。
 */
const LOCKED_ORIGIN_COLUMN = MAX_EXTENSION_OWNER_LABEL_WIDTH + 2; // `skillOriginLabel`'s parens （`skillOriginLabel` が付ける括弧 2 文字分）
const LOCKED_DESCRIPTION_COLUMN = 60 - LOCKED_ORIGIN_COLUMN;

/**
 * The row text a skill is listed under. Split out from the `items` memo (like
 * `skillItemValue`) so the label a user reads is testable without rendering.
 *
 * Reads the extension fields off the full `SkillConfig`, not off the row
 * value: `skillItemValue` carries only what the pick guard matches, and the
 * owner is display-only.
 *
 * 日本語
 * スキルが一覧に表示されるときの行テキスト。`skillItemValue` と同様に `items` の useMemo から
 * 切り出してあり、ユーザーが目にするラベルを描画せずにテストできる。
 *
 * 拡張機能関連のフィールドは行の値ではなく `SkillConfig` 全体から読む。`skillItemValue` は
 * 選択ガードが照合に使う情報だけを持ち、所有者は表示専用だからである。
 * 【補足】出力形式は「名前(24 桁に揃える) 説明(最大 80 桁、1 行化) 由来ラベル」。
 */
export function skillRowLabel(skill: SkillConfig): string {
  return `${truncateToWidth(skill.name, NAME_COLUMN).padEnd(NAME_COLUMN)} ${truncateToWidth(
    oneLine(skill.description),
    80,
  )}  ${truncateToWidth(skillOriginLabel(skill), LOCKED_ORIGIN_COLUMN)}`;
}

function namesFromScope(
  settings: LoadedSettings,
  scope: SettingScope,
): string[] {
  // settings.json is user-editable: `disabled` could be a non-array
  // (e.g. `"disabled": "all"`) OR contain non-strings. Guard with
  // `Array.isArray` BEFORE returning so downstream never sees a
  // non-iterable; the element-level string filter stays with the
  // caller. Mirrors the same defense in
  // `buildDisabledSkillNamesProvider` (config.ts).
  //
  // 日本語
  // settings.json はユーザーが手で編集できるため、`disabled` が配列でない値
  // （例: `"disabled": "all"`）だったり、文字列以外を含んだりする可能性がある。
  // 呼び出し側が反復不可能な値を受け取らないよう、返す前に `Array.isArray` で守る。
  // 要素単位の文字列フィルタは呼び出し側の責務。`buildDisabledSkillNamesProvider`（config.ts）の
  // 同じ防御と揃えている。
  const raw = settings.forScope(scope).settings.skills?.disabled;
  return Array.isArray(raw) ? raw : [];
}

function sortSkills(skills: SkillConfig[]): SkillConfig[] {
  return [...skills].sort(
    (a, b) =>
      LEVEL_ORDER[a.level] - LEVEL_ORDER[b.level] ||
      a.name.localeCompare(b.name),
  );
}

// Collapse line breaks from YAML block scalars so one label stays on one row.
// YAML のブロックスカラー（`|` や `>` で書いた複数行文字列）由来の改行を空白にまとめ、1 つのラベルが 1 行に収まるようにする。
function oneLine(text: string): string {
  return text.replace(/[\n\r\v\f\u0085\u2028\u2029]+/g, ' ').trim();
}

// 【補足】ダイアログ本体の関数コンポーネント。引数の `{ settings, ... }` は props オブジェクトの
// 分割代入（destructuring）で、Java でいえばフィールドをローカル変数に取り出す処理を引数宣言で行っている。
// 状態の流れ: (1) マウント時に SkillManager.listSkills() で一覧を非同期取得 →
// (2) ロック済み/未ロックに分類 → (3) 未ロックの有効スキルを初期選択に →
// (4) キー入力で検索・トグル → (5) Esc/Enter で persistChanges() により保存。
export function SkillsManagerDialog({
  settings,
  config,
  addItem,
  onClose,
  reloadCommands,
  setInputBuffer,
  availableTerminalHeight,
}: SkillsManagerDialogProps): React.JSX.Element {
  const [skills, setSkills] = useState<SkillConfig[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  // Capture the higher-scope disabled lists once at mount.
  // The dialog is short-lived and these are derived from the *current*
  // settings snapshot at open time — using `useMemo` keyed on `settings`
  // would re-derive on every parent re-render and could thrash the
  // `selectedKeys` derivation below.
  //
  // 日本語
  // 上位スコープの無効化リストをマウント時に一度だけ取得する。
  // ダイアログは短命で、これらは開いた時点の *現在の* 設定スナップショットから導出される。
  // `settings` をキーにした `useMemo` だと親の再描画のたびに再導出され、
  // 下の `selectedKeys` の導出を何度もやり直させる恐れがある。
  // 【注意: 実装との差異】コメントは「useMemo を使うと再導出される」と書いているが、実装自体は
  // `useMemo(..., [settings])` を使っている。settings オブジェクトの参照が変わらない限り再計算されないため、
  // 実質的には「マウント時に一度」と同じ挙動になる、という意図と思われる【推測】。
  const higher = useMemo(() => buildHigherDisabled(settings), [settings]);

  const skillManager = config?.getSkillManager() ?? null;

  // 【補足】スキル一覧の非同期読み込み。useEffect 内で async 即時関数を実行し、
  // `cancelled` フラグでアンマウント後（またはskillManager変更後）の setState を防ぐ
  // （React でよく使う「古い非同期結果を捨てる」パターン）。
  // userInvocable が false のスキル（モデル専用でユーザーが直接呼べないもの）は一覧から除外する。
  useEffect(() => {
    if (!skillManager) {
      setLoadError(t('SkillManager not available.'));
      return;
    }
    let cancelled = false;
    (async () => {
      try {
        const list = await skillManager.listSkills();
        const userInvocableList = list.filter(
          (skill) => skill.userInvocable !== false,
        );
        if (!cancelled) setSkills(sortSkills(userInvocableList));
      } catch (e) {
        if (!cancelled) {
          setLoadError(e instanceof Error ? e.message : String(e));
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [skillManager]);

  // Memoize so the `?? []` fallback doesn't produce a fresh array on every
  // render — that would invalidate every downstream useMemo dependency.
  // `?? []` のフォールバックが描画のたびに新しい配列を作らないようメモ化する。
  // 新しい配列になると、後続のすべての useMemo の依存が無効化されて再計算されてしまう。
  // 【補足】`lockedIn(s)` が null 以外（ロック理由のスコープ名）ならロック済み、null なら切り替え可能。
  const allSkills = useMemo(() => skills ?? [], [skills]);
  const lockedSkills = useMemo(
    () => allSkills.filter((s) => higher.lockedIn(s) !== null),
    [allSkills, higher],
  );
  const unlockedSkills = useMemo(
    () => allSkills.filter((s) => higher.lockedIn(s) === null),
    [allSkills, higher],
  );

  const initialSelectedKeys = useMemo(
    () =>
      new Set(
        unlockedSkills
          .filter((skill) => config?.isSkillEnabled(skill) ?? true)
          .map((skill) => skill.name),
      ),
    [config, unlockedSkills],
  );

  // Initial selection: every effectively enabled, unlocked skill.
  // Checked = enabled.
  // 初期選択: 実際に有効になっている、ロックされていないスキルすべて。
  // チェック済み = 有効。
  // 【補足】selectedKeys は null（未初期化）で始まり、一覧の読み込み後に一度だけ初期値が入る。
  // null と「空配列（すべて無効）」を区別することで、読み込み前の Esc で全無効として保存する事故を防ぐ
  // （handleSaveAndClose のガード参照）。
  const [selectedKeys, setSelectedKeys] = useState<string[] | null>(null);
  useEffect(() => {
    if (selectedKeys !== null || unlockedSkills.length === 0) return;
    setSelectedKeys([...initialSelectedKeys]);
  }, [unlockedSkills, initialSelectedKeys, selectedKeys]);

  // Height-budget tiers. `compact` sheds border, paddingY, and footer
  // (6 rows) — mirroring the /statusline compact path. `bare` sheds the
  // remaining 5-row compact frame (title/subtitle/search/margin) too, so
  // budgets ≤ 5 render only the list; otherwise the frame floors at 6 rows
  // and the interactive list is the row that clips.
  //
  // 日本語
  // 高さ予算に応じた段階（tier）。`compact` は枠線・上下パディング・フッター（計 6 行）を省く
  // （/statusline の compact 表示と同じ方針）。`bare` はさらに残りの 5 行分の compact 枠
  // （タイトル/サブタイトル/検索/マージン）も省くため、予算が 5 行以下なら一覧だけを描画する。
  // それ以外では枠の最小は 6 行で、切り詰められるのは操作可能な一覧の行になる。
  const compact =
    availableTerminalHeight !== undefined &&
    availableTerminalHeight <= SKILLS_DIALOG_FIXED_ROWS;
  const bare =
    availableTerminalHeight !== undefined &&
    availableTerminalHeight <= SKILLS_DIALOG_FIXED_ROWS - 6;
  const frameRows = bare
    ? 0
    : compact
      ? SKILLS_DIALOG_FIXED_ROWS - 6
      : SKILLS_DIALOG_FIXED_ROWS;

  // The search row is hidden in bare mode, so a retained query must not
  // filter the list invisibly (mirrors the /statusline `hasFullLayout`
  // gate).
  // bare モードでは検索行が非表示なので、残っている検索語で一覧を見えないまま絞り込んではならない
  // （/statusline の `hasFullLayout` による制御と同じ）。
  // 【補足】検索は名前と説明の大文字小文字を無視した部分一致。ロック済み一覧（filteredLocked）にも同じ条件を適用する。
  const filteredUnlocked = useMemo(() => {
    const normalizedQuery = query.trim().toLowerCase();
    if (!normalizedQuery || bare) return unlockedSkills;
    return unlockedSkills.filter(
      (s) =>
        s.name.toLowerCase().includes(normalizedQuery) ||
        s.description.toLowerCase().includes(normalizedQuery),
    );
  }, [unlockedSkills, query, bare]);

  const filteredLocked = useMemo(() => {
    const normalizedQuery = query.trim().toLowerCase();
    if (!normalizedQuery || bare) return lockedSkills;
    return lockedSkills.filter(
      (s) =>
        s.name.toLowerCase().includes(normalizedQuery) ||
        s.description.toLowerCase().includes(normalizedQuery),
    );
  }, [lockedSkills, query, bare]);

  const items = useMemo<Array<MultiSelectItem<SkillItemValue>>>(
    () =>
      filteredUnlocked.map((s) => ({
        key: s.name,
        value: skillItemValue(s),
        label: skillRowLabel(s),
      })),
    [filteredUnlocked],
  );

  // Persist any pending toggle changes. Returns:
  //   - 'ok'        — write succeeded (or no-op because nothing changed)
  //   - 'untrusted' — workspace is untrusted; follow-up actions (e.g. pick)
  //                   should be aborted, error already surfaced to the user
  //   - 'error'     — settings.setValue threw; error surfaced to the user.
  //                   Caller should still close the dialog so the user is
  //                   not stuck with a re-throwing Esc handler.
  // The Esc-during-loading race is handled BY THE CALLER (see
  // `handleSaveAndClose`) — `persistChanges` assumes data is loaded.
  //
  // 日本語
  // 保留中のトグル変更を永続化する。戻り値:
  //   - 'ok'        — 書き込み成功（または変更なしで何もしなかった）
  //   - 'untrusted' — ワークスペースが信頼されていない。後続の操作（例: pick）は中止すべきで、
  //                   エラーは既にユーザーに表示済み
  //   - 'error'     — settings.setValue が例外を投げた。エラーはユーザーに表示済み。
  //                   呼び出し側はそれでもダイアログを閉じるべき（Esc ハンドラが例外を投げ続けて
  //                   ユーザーが抜け出せなくなるのを防ぐため）。
  // 読み込み中に Esc が押される競合は *呼び出し側* が処理する（`handleSaveAndClose` 参照）。
  // `persistChanges` はデータが読み込み済みである前提。
  // 【補足】戻り値の型にはもう 1 つ 'refresh-failed'（保存は成功したがコマンド/スキルの再読み込みが失敗）がある。
  // 戻り値型 `'ok' | 'untrusted' | ...` は文字列リテラルのユニオン型で、Java の enum に近い役割を果たす。
  // 処理手順:
  //   1. 未信頼ワークスペースなら書き込まずに 'untrusted'
  //   2. computeWorkspaceSkillListUpdates() で新しい disabled/enabled リストと変更有無を計算
  //   3. 変更があったリストだけ settings.setValues() でワークスペーススコープに書き込む（空なら undefined で削除）
  //   4. reloadCommands() → notifyConfigChanged() の順で、スラッシュコマンドとモデル向けスキル一覧を更新
  const persistChanges = useCallback(async (): Promise<
    'ok' | 'untrusted' | 'error' | 'refresh-failed'
  > => {
    if (!settings.isTrusted) {
      addItem(
        {
          type: MessageType.ERROR,
          text: t(
            'Workspace is untrusted; workspace settings are ignored by the merged config. Run /trust first to persist skills changes here, or edit ~/.qwen/settings.json directly to manage skills at user scope.',
          ),
        },
        Date.now(),
      );
      return 'untrusted';
    }

    const selected = new Set(selectedKeys ?? []);
    const workspaceDisabled = namesFromScope(
      settings,
      SettingScope.Workspace,
    ).filter((name): name is string => typeof name === 'string');
    const { disabled, enabled, disabledChanged, enabledChanged } =
      computeWorkspaceSkillListUpdates(
        workspaceDisabled,
        skillSettingStrings(settings, SettingScope.Workspace, 'enabled'),
        unlockedSkills.map((skill) => ({
          name: skill.name,
          wasEnabled: initialSelectedKeys.has(skill.name),
          isEnabled: selected.has(skill.name),
        })),
      );
    if (!disabledChanged && !enabledChanged) return 'ok';

    try {
      settings.setValues([
        ...(disabledChanged
          ? [
              {
                scope: SettingScope.Workspace,
                key: 'skills.disabled',
                value: disabled.length > 0 ? disabled : undefined,
              },
            ]
          : []),
        ...(enabledChanged
          ? [
              {
                scope: SettingScope.Workspace,
                key: 'skills.enabled',
                value: enabled.length > 0 ? enabled : undefined,
              },
            ]
          : []),
      ]);
    } catch (e) {
      addItem(
        {
          type: MessageType.ERROR,
          text: t('Failed to save skills configuration: {{error}}', {
            error: e instanceof Error ? e.message : String(e),
          }),
        },
        Date.now(),
      );
      return 'error';
    }

    try {
      // ORDER MATTERS — must NOT be Promise.all. `reloadCommands` rebuilds
      // CommandService AND re-registers the `modelInvocableCommandsProvider`
      // closure over the new instance; `notifyConfigChanged` triggers
      // `SkillTool.refreshSkills`, which calls that provider. Running them
      // in parallel can let the model description pick up the OLD provider,
      // leaking the just-disabled skill back into `<available_skills>` as
      // a command-form entry.
      //
      // 日本語
      // 順序が重要 — Promise.all にしてはならない。`reloadCommands` は CommandService を再構築し、
      // 新しいインスタンスを参照する `modelInvocableCommandsProvider` クロージャを再登録する。
      // `notifyConfigChanged` は `SkillTool.refreshSkills` を起動し、それがそのプロバイダーを呼ぶ。
      // 並列に実行すると、モデル向けのツール説明が *古い* プロバイダーを拾ってしまい、
      // 無効化したばかりのスキルがコマンド形式の項目として `<available_skills>` に漏れ戻る恐れがある。
      await reloadCommands();
      if (skillManager) {
        // Tell `slashCommandProcessor`'s change-listener to skip its own
        // `reloadCommands()` — we just awaited one above, the listener's
        // fire-and-forget reload would be a wasted CommandService
        // rebuild. SkillTool's listener still runs normally so the model
        // description picks up the new disabled set. One-shot consumed
        // by the next `notifyChangeListeners` call.
        //
        // 日本語
        // `slashCommandProcessor` の変更リスナーに、自前の `reloadCommands()` をスキップするよう伝える。
        // 直前で既に 1 回 await 済みなので、リスナー側の投げっぱなし（fire-and-forget）の再読み込みは
        // CommandService の無駄な再構築になる。SkillTool のリスナーは通常どおり動くため、
        // モデル向けの説明には新しい無効化セットが反映される。このフラグは次の
        // `notifyChangeListeners` 呼び出しで一度だけ消費される（ワンショット）。
        skillManager.suppressNextSlashReload();
        await skillManager.notifyConfigChanged();
      }
    } catch (e) {
      addItem(
        {
          type: MessageType.WARNING,
          text: t(
            'Skills configuration saved, but refresh failed: {{error}}. Restart to ensure the new state is applied.',
            { error: e instanceof Error ? e.message : String(e) },
          ),
        },
        Date.now(),
      );
      return 'refresh-failed';
    }
    return 'ok';
  }, [
    addItem,
    initialSelectedKeys,
    reloadCommands,
    selectedKeys,
    settings,
    skillManager,
    unlockedSkills,
  ]);

  // Esc handler: auto-save current toggle state and close. Replaces the
  // earlier "save = Enter, Esc = cancel" model with auto-save on exit.
  //
  // Esc-during-loading guard: if the user presses Esc before `skills` and
  // `selectedKeys` finish loading, we have no signal for "what should the
  // disabled set look like" — `selectedKeys ?? []` would compute an empty
  // selection, treat every unlocked skill as just-disabled (in fact the
  // unlocked set is also empty here), and quietly clear any pre-existing
  // workspace `skills.disabled` entry. Just close — there is nothing to
  // save yet.
  //
  // 日本語
  // Esc ハンドラ: 現在のトグル状態を自動保存して閉じる。以前の「Enter で保存、Esc でキャンセル」
  // という方式を、終了時の自動保存に置き換えたもの。
  //
  // 読み込み中の Esc に対するガード: `skills` と `selectedKeys` の読み込みが終わる前に Esc が
  // 押された場合、「無効化セットがどうあるべきか」を判断する手がかりがない。`selectedKeys ?? []` だと
  // 空の選択として計算され、すべての未ロックスキルを「今無効化された」と扱い（実際にはこの時点では
  // 未ロック集合も空だが）、既存のワークスペース `skills.disabled` 項目を黙って消してしまう。
  // まだ保存するものは無いので、単に閉じる。
  const handleSaveAndClose = useCallback(async () => {
    if (skills === null || selectedKeys === null) {
      onClose();
      return;
    }
    const result = await persistChanges();
    if (result === 'ok') {
      addItem(
        {
          type: MessageType.INFO,
          text: t('Skills configuration saved.'),
        },
        Date.now(),
      );
    }
    onClose();
  }, [addItem, onClose, persistChanges, selectedKeys, skills]);

  // Enter handler: save pending toggles, close, and DROP `/<skill-name>`
  // into the input buffer WITHOUT submitting. The user reviews and hits
  // Enter themselves to send. This is "select" semantic — the dialog
  // points at a skill, the user decides whether/when to invoke.
  //
  // 日本語
  // Enter ハンドラ: 保留中のトグルを保存し、ダイアログを閉じ、`/<skill-name>` を入力バッファに
  // 「送信せずに」入れる。ユーザーが確認して自分で Enter を押して送信する。これは「選択」の意味で、
  // ダイアログはスキルを指し示すだけで、呼び出すかどうか・いつ呼ぶかはユーザーが決める。
  const handlePick = useCallback(
    async (skill: SkillItemValue) => {
      // A pick must still be enabled and pass the shared lock decision.
      // 選択するスキルは有効のままであり、共通のロック判定も通過している必要がある。
      const isEnabled =
        selectedKeys !== null &&
        selectedKeys.includes(skill.name) &&
        higher.lockedIn(skill) === null;
      if (!isEnabled) {
        // Persist any OTHER pending toggles before bailing — otherwise
        // the user's session-long edits get silently discarded just
        // because their cursor happened to land on a toggled-off row when
        // they pressed Enter. Mirrors handleSaveAndClose
        // (Esc) which persists unconditionally once data has loaded.
        //
        // 日本語
        // 中断する前に、*他の* 保留中のトグルを保存する。そうしないと、Enter を押したときに
        // カーソルがたまたま無効化された行にあっただけで、セッション中の編集が黙って捨てられてしまう。
        // データ読み込み後は無条件に保存する handleSaveAndClose（Esc）と同じ方針。
        if (skills !== null && selectedKeys !== null) {
          await persistChanges();
        }
        onClose();
        return;
      }
      const result = await persistChanges();
      onClose();
      if (result === 'ok') {
        setInputBuffer(`/${skill.name}`);
      }
    },
    [higher, onClose, persistChanges, selectedKeys, setInputBuffer, skills],
  );

  // 【補足】キー入力の振り分け。useKeypress（hooks/useKeypress.ts）はターミナルの生入力を
  // キーイベントに変換して渡すカスタムフック。ここでは Esc・検索文字入力を処理し、
  // 上下移動・スペース・Enter は return で何もせず MultiSelect 側のハンドラに任せる。
  useKeypress(
    (key) => {
      if (key.name === 'escape') {
        // Esc with active search: just clear the query (refining without
        // exiting is intuitive). Esc on an empty search: auto-save and
        // close — there is no longer a "cancel without saving" path,
        // matching the user-requested keymap (Esc = exit, changes stick).
        //
        // 日本語
        // 検索中の Esc: 検索語だけをクリアする（終了せずに絞り込みをやり直せる方が直感的）。
        // 検索語が空のときの Esc: 自動保存して閉じる。「保存せずにキャンセル」する経路はもう無い。
        // ユーザーが要望したキー割り当て（Esc = 終了、変更は保持）に合わせている。
        if (!bare && query) {
          setQuery('');
          return;
        }
        void handleSaveAndClose();
        return;
      }

      // Search-row inputs are also suppressed in bare mode (the query is
      // hidden there and bypassed in filtering) — same rationale as above.
      // 検索行への入力も bare モードでは抑止する（そこでは検索語が非表示で、絞り込みにも使われない）。理由は上と同じ。
      if (!bare && (key.name === 'backspace' || key.name === 'delete')) {
        setQuery((current) => current.slice(0, -1));
        return;
      }

      // Defer navigation/selection keys to MultiSelect.
      // j/k are only deferred when no search query is active — they are
      // valid filter characters (e.g. "json", "jwt", "kotlin", "jdk").
      // When the user IS searching, MultiSelect receives
      // `disableVimNav={true}` which disables its vim-style key handlers,
      // so j/k flow through to the printable-character branch below.
      //
      // 日本語
      // 移動・選択キーは MultiSelect に任せる。
      // j/k は検索語が無いときだけ MultiSelect に任せる。これらは検索文字として正当だからである
      // （例: "json", "jwt", "kotlin", "jdk"）。検索中は MultiSelect に `disableVimNav={true}` が渡され、
      // vim 風のキー操作が無効になるため、j/k は下の印字可能文字の分岐に流れる。
      if ((key.name === 'j' || key.name === 'k') && (bare || !query)) {
        return;
      }
      if (
        key.name === 'up' ||
        key.name === 'down' ||
        key.name === 'space' ||
        key.name === 'return'
      ) {
        return;
      }

      // 【補足】Ctrl/Meta なしの 1 文字で、ASCII の印字可能範囲（'!'〜'~'）のものだけを検索語に追記する。
      // 空白は 'space' として上で MultiSelect に渡るため、検索語には含まれない。
      if (
        !bare &&
        !key.ctrl &&
        !key.meta &&
        key.sequence.length === 1 &&
        key.sequence >= '!' &&
        key.sequence <= '~'
      ) {
        setQuery((current) => `${current}${key.sequence}`);
      }
    },
    { isActive: true },
  );

  // 【補足】residual は固定枠を除いた一覧に使える行数。高さ指定が無ければ実質無制限とし、
  // 一覧の表示件数は最大 15 件・最小 1 件に制限する。
  const hasQuery = !bare && query.trim().length > 0;
  const residual =
    availableTerminalHeight === undefined
      ? Number.MAX_SAFE_INTEGER
      : Math.max(0, availableTerminalHeight - frameRows);
  const maxItemsToShow = Math.min(15, Math.max(1, residual));

  if (loadError || skills === null) {
    return (
      <Box
        borderStyle={compact ? undefined : 'round'}
        borderColor={theme.border.default}
        flexDirection="column"
        paddingX={1}
        paddingY={compact ? 0 : 1}
        width="100%"
      >
        {!bare && (
          <Text bold wrap="truncate">
            {t('Manage Skills')}
          </Text>
        )}
        <Box marginTop={bare ? 0 : 1}>
          <Text
            color={loadError ? theme.status.error : theme.text.secondary}
            wrap="truncate"
          >
            {loadError
              ? t('Failed to load skills: {{error}}', { error: loadError })
              : t('Loading skills…')}
          </Text>
        </Box>
        {loadError && !compact && (
          <Box marginTop={1}>
            <Text color={theme.text.secondary} wrap="truncate">
              {t('Press esc to close.')}
            </Text>
          </Box>
        )}
      </Box>
    );
  }

  // Counts shown in the header so users can see filter effect at a glance.
  // ヘッダーに件数を表示し、絞り込みの効果がひと目でわかるようにする。
  // 【補足】ロック済みセクションの行数計算:
  //   - actionableRows: MultiSelect が実際に使う行数
  //   - lockedChromeRows: ロック済みセクションの見出し(1) + 上マージン(選択可能行があるときだけ 1)
  //   - lockedBudget: 残りの行数。ここに収まらないロック行は「N locked not shown」として件数のみ表示する
  const totalCount = allSkills.length;
  const matchedCount = filteredUnlocked.length + filteredLocked.length;
  const actionableRows = Math.min(items.length, maxItemsToShow);
  const lockedChromeRows = actionableRows > 0 ? 2 : 1;
  const lockedBudget = Math.max(0, residual - actionableRows);
  // Bare mode has no subtitle for the hidden count, so reserve a list row.
  // bare モードには非表示件数を出すサブタイトルが無いため、一覧の 1 行を件数表示用に確保する。
  const countRows =
    bare && filteredLocked.length + lockedChromeRows > lockedBudget ? 1 : 0;
  const visibleLocked = filteredLocked.slice(
    0,
    Math.max(0, lockedBudget - lockedChromeRows - countRows),
  );
  const hiddenLockedCount = filteredLocked.length - visibleLocked.length;
  const lockedCount = t('{{count}} locked not shown', {
    count: String(hiddenLockedCount),
  });
  const countInList = items.length === 0 && visibleLocked.length === 0;

  return (
    <Box
      borderStyle={compact ? undefined : 'round'}
      borderColor={theme.border.default}
      flexDirection="column"
      paddingX={1}
      paddingY={compact ? 0 : 1}
      width="100%"
    >
      {!bare && (
        <>
          <Text bold wrap="truncate">
            {t('Manage Skills')}
          </Text>
          <Text color={theme.text.secondary} wrap="truncate">
            {hasQuery
              ? t('{{matched}} / {{total}} skills · ', {
                  matched: String(matchedCount),
                  total: String(totalCount),
                })
              : t('{{count}} skills · ', { count: String(totalCount) })}
            {hiddenLockedCount > 0 && !countInList ? `${lockedCount} · ` : ''}
            {t(
              'Space toggle · Enter pick (fill input) · Esc save & exit · workspace scope',
            )}
          </Text>
        </>
      )}

      {!bare && (
        <Box marginTop={1} flexDirection="column">
          <Text wrap="truncate">
            <Text color={hasQuery ? theme.text.accent : theme.text.secondary}>
              {t('Search:')}{' '}
            </Text>
            {query || (
              <Text color={theme.text.secondary} dimColor>
                {t('type to filter…')}
              </Text>
            )}
          </Text>
        </Box>
      )}

      <Box marginTop={bare ? 0 : 1} flexDirection="column">
        {allSkills.length === 0 ? (
          <Text color={theme.text.secondary} wrap="truncate">
            {t('No skills are currently available.')}
          </Text>
        ) : items.length > 0 ? (
          <MultiSelect
            items={items}
            disableVimNav={!bare && !!query}
            selectedKeys={selectedKeys ?? []}
            onSelectedKeysChange={setSelectedKeys}
            // Enter saves and fills the input with the highlighted skill.
            // Enter で保存し、ハイライト中のスキルを入力欄に入れる。
            onConfirm={(_selected, activeSkill) => {
              void handlePick(activeSkill);
            }}
            showNumbers={false}
            checkedText="[x]"
            showActiveMarker
            truncateLabels
            maxItemsToShow={maxItemsToShow}
          />
        ) : filteredLocked.length > 0 && visibleLocked.length === 0 ? (
          <Text color={theme.text.secondary} dimColor wrap="truncate">
            {lockedCount}
          </Text>
        ) : filteredLocked.length > 0 ? null : (
          <Text color={theme.text.secondary} wrap="truncate">
            {t('No skills match the search.')}
          </Text>
        )}

        {visibleLocked.length > 0 && (
          <Box marginTop={items.length > 0 ? 1 : 0} flexDirection="column">
            <Text color={theme.text.secondary} wrap="truncate">
              {t('Locked by settings entries you cannot toggle here:')}
            </Text>
            {visibleLocked.map((s) => {
              // Scope identifiers (System / User / SystemDefaults) stay as
              // untranslated technical labels — they refer to settings file
              // scopes by name and matching them exactly helps users locate
              // the offending entry.
              //
              // 日本語
              // スコープ識別子（System / User / SystemDefaults）は翻訳しない技術ラベルのままにする。
              // 設定ファイルのスコープを名前で指しており、完全一致させることで
              // ユーザーが原因の項目を探しやすくなる。
              //
              // 【補足】下の JSX 内コメント（Appended outside the template ...）の訳:
              // 由来ラベルはテンプレートに埋め込まず外側で連結している。由来は `skillOriginLabel` 内で
              // 翻訳済みなので新しい翻訳文字列が不要で、ロック理由の位置も変わらない。
              // 行内の他の列と同様に幅を制限している。
              const scopeName = higher.lockedIn(s) ?? t('higher scope');
              return (
                <Text key={s.name} dimColor wrap="truncate">
                  {t('  {{name}} {{description}}  [locked: {{scope}}]', {
                    name: truncateToWidth(s.name, NAME_COLUMN).padEnd(
                      NAME_COLUMN,
                    ),
                    description: truncateToWidth(
                      oneLine(s.description),
                      LOCKED_DESCRIPTION_COLUMN,
                    ),
                    scope: scopeName,
                  })}
                  {/* Appended outside the template rather than interpolated: the
                    origin is already translated inside `skillOriginLabel`, so
                    this costs no new string and the locked reason keeps its
                    place. Bounded like every other column on the row. */}
                  {`  ${truncateToWidth(skillOriginLabel(s), LOCKED_ORIGIN_COLUMN)}`}
                </Text>
              );
            })}
          </Box>
        )}
        {bare && hiddenLockedCount > 0 && lockedBudget > 0 && !countInList && (
          <Text color={theme.text.secondary} dimColor wrap="truncate">
            {lockedCount}
          </Text>
        )}
      </Box>

      {!compact && (
        <Box marginTop={1}>
          <Text color={theme.text.secondary} dimColor wrap="truncate">
            {t('↑/↓ navigate · backspace edits search')}
          </Text>
        </Box>
      )}
    </Box>
  );
}
