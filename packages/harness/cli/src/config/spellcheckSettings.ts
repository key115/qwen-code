/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Resolution of the `spellcheck` block.
 *
 * Read from trusted scopes only, and taken whole rather than merged field by
 * field. `checker` and `language` decide which executable is spawned and with
 * what arguments, so a block that travels with a repository would be a way to
 * pick the program this process runs. Trust filtering is not enough on its own:
 * it empties `workspace` in an untrusted folder, but `.qwen/settings.local.json`
 * is read as-is and a clone can carry one.
 *
 * Taking the block whole is what makes "the trusted scopes decide" true. Under a
 * field-level merge a repository could supply `checker` while the user supplied
 * only `enabled`, and the effective configuration would be neither party's.
 */
// `spellcheck` ブロックの解決。
// 信頼済みスコープだけから、設定をフィールド単位でマージせずにブロック全体として読む。
// `checker` と `language` は起動する
// プログラムと引数を決めるため、リポジトリに同梱された設定には選択させない。
// 未信頼フォルダーでは `workspace` は空になる一方、
// `.qwen/settings.local.json` は記載どおり読まれるので、
// 通常の信頼フィルターだけでは十分でない。
// 信頼できるスコープだけで決めるには、ブロックを丸ごと採用する必要がある。フィールドごと
// にマージすると、利用者が `enabled` だけを指定したときにリポジトリ側の
// `checker` が混ざり、どちらも指定していない組み合わせになってしまう。

// 【補足】このファイルの役割: 入力欄のスペルチェック機能の設定（spellcheck ブロック）を、
// セキュリティを考慮した独自の規則で解決する。通常の設定は mergeSettings() でフィールド単位に
// マージされるが、spellcheck は外部の実行ファイル（aspell / hunspell 等）を起動するため、
// Flag 層か User 層のどちらか 1 つのブロックだけを採用する。
// 呼び出し元: ui/hooks/useSpellcheckHighlights.ts（useMemo 内で resolveSpellcheckSettings を呼ぶ）。

import { runLogger } from '@qwen-code/core';
import type { SettingsFile } from './settings.js';
import type { SpellcheckCheckerSetting } from './settingsSchema.js';
import { isValidDictionaryName } from '../spellcheck/protocol.js';

/** The subset of `LoadedSettings` / `LoadedSettingsSnapshot` this reads. */
// ここで参照する `LoadedSettings` / `LoadedSettingsSnapshot` の一部。
export interface SpellcheckSettingsSource {
  user: SettingsFile;
  project: SettingsFile;
  local: SettingsFile;
  flag: SettingsFile;
}

export interface ResolvedSpellcheckSettings {
  enabled: boolean;
  checker: SpellcheckCheckerSetting;
  /** A validated plain dictionary name, or undefined for the checker's own default. */
  // 検証済みの辞書名。undefined ならチェッカー自身の既定値を使う。
  language: string | undefined;
  /** Normalized by the render layer, which owns the color forms. */
  // 色の表現を管理する描画層で正規化する。
  color: string | undefined;
}

// 【補足】設定が無いときに返す既定値。Object.freeze で実行時にも変更不可にしている
// （TypeScript の readonly はコンパイル時だけの制約なので、共有オブジェクトを守るために併用）。
// `'auto' as const` はリテラル型 'auto' として扱わせる指定で、string に広がらないようにする。
export const SPELLCHECK_DISABLED: ResolvedSpellcheckSettings = Object.freeze({
  enabled: false,
  checker: 'auto' as const,
  language: undefined,
  color: undefined,
});

type SpellcheckBlock = NonNullable<SettingsFile['settings']['spellcheck']>;

// Advisory logs, once per process each. They explain a block that was written
// but does not apply; repeating that on every keystroke would bury it.
// 適用されなかった設定とその理由を伝えるログ。それぞれプロセスごとに
// 1 回だけ記録し、キー入力のたびに同じ説明でログが埋まるのを防ぐ。
let warnedRepositoryScope = false;
let warnedMaskedEnable = false;

/** Test seam: the warnings are one-shot, so a suite needs to rearm them. */
// 警告は一度しか出ないため、テストで再度出せる状態に戻すための差し替え箇所。
export function resetSpellcheckSettingsWarningsForTesting(): void {
  warnedRepositoryScope = false;
  warnedMaskedEnable = false;
}

function readBlock(file: SettingsFile | undefined): SpellcheckBlock | undefined {
  const block = file?.settings?.spellcheck;
  return block && typeof block === 'object' ? block : undefined;
}

function isEnabled(block: SpellcheckBlock | undefined): boolean {
  return block?.enabled === true;
}

/**
 * The effective spellcheck configuration.
 *
 * The flag scope wins over the user scope, whole block against whole block.
 * Repository scopes are not read.
 */
// 実際に適用するスペルチェック設定。
// フラグ層のブロック全体が、ユーザー層のブロック全体より優先される。
// リポジトリのスコープは読み込まない。
export function resolveSpellcheckSettings(
  settings: SpellcheckSettingsSource,
): ResolvedSpellcheckSettings {
  // 【補足】`??` は左辺が null/undefined のときだけ右辺を使う（Null 合体演算子）。
  // ブロックが存在すれば、中身が enabled: false だけでも Flag 層が User 層を丸ごと覆い隠す。
  const flagBlock = readBlock(settings.flag);
  const userBlock = readBlock(settings.user);
  const effective = flagBlock ?? userBlock;

  const projectBlock = readBlock(settings.project);
  const localBlock = readBlock(settings.local);
  if (!warnedRepositoryScope && (projectBlock || localBlock)) {
    warnedRepositoryScope = true;
    runLogger.debug(
      '[spellcheck] a `spellcheck` block in project settings is ignored; ' +
        'configure spell checking in your own settings file instead',
    );
  }

  const enabled = isEnabled(effective);
  if (!warnedMaskedEnable && !enabled) {
    // Only speak up when someone actually asked for spell checking somewhere
    // and it did not survive. `enabled: false` is not a mistake to report.
    // どこかでスペルチェックを有効にする指定があり、最終的に適用されなかった場合だけ通知する。
    // `enabled: false` は報告すべき誤りではない。
    const maskedScope = [
      projectBlock,
      localBlock,
      effective === flagBlock ? userBlock : undefined,
    ].find(isEnabled);
    if (maskedScope) {
      warnedMaskedEnable = true;
      runLogger.debug(
        '[spellcheck] `enabled: true` is set in a block that does not apply, ' +
          'so spell checking is off. The whole block from the ' +
          'highest-precedence trusted scope applies; blocks are not merged ' +
          'field by field.',
      );
    }
  }

  if (!effective) return SPELLCHECK_DISABLED;

  // 【補足】language はチェッカーのコマンドライン引数になるので、isValidDictionaryName で
  // 素の辞書名（例: en_US）だけを許可し、パスやオプションに見える値は無視する（引数注入対策）。
  const language = effective.language;
  let resolvedLanguage: string | undefined;
  if (typeof language === 'string' && language !== '') {
    if (isValidDictionaryName(language)) {
      resolvedLanguage = language;
    } else {
      runLogger.debug(
        `[spellcheck] ignoring language "${language}" (not a plain dictionary ` +
          `name); the checker's default dictionary applies`,
      );
    }
  }

  return {
    enabled,
    // `checker` is an enum, so settings validation has already pruned any value
    // outside the option set before this reads it.
    // `checker` は列挙型なので、許容値以外の指定はここで
    // 読む前に設定の検証で取り除かれている。
    checker: (effective.checker as SpellcheckCheckerSetting | undefined) ?? 'auto',
    language: resolvedLanguage,
    color: typeof effective.color === 'string' ? effective.color : undefined,
  };
}
