/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 入力の途中（行頭以外）に打った「/コマンド名の一部」に対して、
// 続きを薄い文字（ゴーストテキスト / ghost text）で表示する補完ロジック。
// 例: 「これを /pl」と打つと「an」が淡色で出て、Tab で「/plan 」が確定する。
// 呼び出し元: ui/hooks/useInlineCommandGhost.ts（入力欄の状態からクエリを取り出し、候補を描画・確定する）。
// 行頭の / は別の仕組み（ドロップダウンのあいまい検索）が担当し、こちらは前方一致だけを扱う。

import type { SlashCommand } from '../commands/types.js';

/**
 * Characters a mid-input `/` may follow: whitespace, or the fullwidth
 * punctuation Chinese prose puts before a token.
 *
 * Only fullwidth marks are listed. Halfwidth equivalents are covered by the
 * space that English writing puts before the `/` anyway, and adding them would
 * turn ordinary text like `a,/b` into a trigger. Fullwidth curly quotes
 * (`“` `”`) are deliberately absent too — macOS and Word produce them in
 * *English* text, so `run “/usr` would start a command lookup on `usr`.
 *
 * This is the single source of truth: `highlight.ts` consumes the same
 * constant so a mid-line command that triggers a ghost is also the one that
 * gets highlighted.
 */
// 入力途中の / の直前に許すのは、空白と、中国語の文章でトークンの前に置く全角の句読記号。
// 英語で半角記号の後ろに来る / は通常空白でも区切られ、半角まで認めると a,/b のような普通の入力で発動する。
// 曲線状の引用符も macOS や Word が英文で使うため、英語の引用内の /usr がコマンド検索にならないよう除外する。
// highlight.ts も同じ定数を使い、行の途中で補完を出すコマンドと強調するコマンドを一致させる。
export const MID_INPUT_SLASH_SEPARATORS = '\\s。、，；：？！（）';

/**
 * A mid-input command token is a `/` that follows one of the separators above,
 * plus at least one command-name character, anchored at the cursor. Requiring
 * a leading separator is what keeps this path disjoint from the line-start `/`
 * dropdown, which owns fuzzy matching and subcommands.
 *
 * At least one character is required after the `/` on purpose: a bare `/`
 * appears in ordinary prose and arithmetic ("50 / 3"), and completing it to an
 * arbitrary alphabetically-first command would be noise rather than help.
 */
// 入力途中のコマンドトークンは、前述の区切り文字に続く / と、その後の 1 文字以上のコマンド名で構成し、カーソル位置で終わる。
// 先頭の区切りを必須にすることで、あいまい検索とサブコマンドを扱う行頭の候補一覧と対象を分ける。
// 50 / 3 のように単独の / は通常の文章や計算にも現れるため、任意の先頭候補を示さないよう、少なくとも 1 文字の入力を求める。
const MID_INPUT_SLASH_REGEX = new RegExp(
  `[${MID_INPUT_SLASH_SEPARATORS}]/([a-zA-Z0-9._:-]+)$`,
);

/**
 * Extracts the partial command name of a mid-input `/` token.
 *
 * Callers pass the text preceding the cursor **on the cursor's logical line**,
 * prefixed with a synthetic `'\n'` when the cursor is not on the first line.
 * That prefix makes a continuation line's leading `/` match (its real
 * predecessor is a newline) while the very first character of the input still
 * does not — that case belongs to the dropdown.
 *
 * Working per-line rather than slicing the whole buffer avoids a code-unit vs.
 * code-point mismatch: text-buffer offsets are code-point based, but
 * `String.prototype.slice` is not.
 *
 * @returns The typed partial name without the leading `/`, or null.
 */
// 入力途中の / に続く未完成のコマンド名を取得する。
// 呼び出し側はカーソルのある論理行で、その前までのテキストを渡す。
// 2 行目以降では仮の改行を前に足し、直前に実際の改行がある行頭の / にも一致させる。
// 入力全体の先頭は候補一覧の担当。
// バッファーの位置はコードポイント単位、String.prototype.slice は UTF-16 単位なので、入力全体ではなく行単位で処理してずれを避ける。
// / を除く未完成の名前か null を返す。
export function findMidInputSlashQuery(
  textBeforeCursor: string,
): string | null {
  const match = MID_INPUT_SLASH_REGEX.exec(textBeforeCursor);
  return match ? match[1] : null;
}

export interface CommandGhostMatch {
  /**
   * The token to insert after the `/`. A complete command name when exactly one
   * command matched, otherwise the prefix every matching command agrees on.
   * Never contains whitespace or `/`.
   */
  // / の後に挿入するトークン。
  // 候補が一つなら完全なコマンド名、複数なら全候補が共有する接頭辞。
  // 空白や / は含まない。
  token: string;
  /**
   * Whether exactly one command matched, i.e. `token` is a complete name and no
   * longer name shares it. Decides the trailing space on accept — the same rule
   * bash uses, where an ambiguous common prefix never gets one.
   */
  // 一致したコマンドが一つだけで、token と同じ接頭辞を持つより長い名前がないかを示す。
  // 採用時に末尾の空白を付ける条件で、bash と同様に曖昧な接頭辞には付けない。
  isUniqueMatch: boolean;
  /** The not-yet-typed remainder, rendered as ghost text. Never empty. */
  // 候補として淡く表示する、まだ入力されていない残りの部分。
  // 空になることはない。
  suffix: string;
}

// Mirrors findCommandByPart / commandMatchTier: name → displayName → altName.
// findCommandByPart と commandMatchTier に合わせ、name、displayName、altName の順にする。
const CANDIDATE_TIERS = ['name', 'displayName', 'altName'] as const;

// 【補足】補完候補 1 つ。text は照合する綴り、tier は優先度（0 = 正式名、1 = 表示名、2 = 別名）。
interface Candidate {
  text: string;
  tier: number;
  command: SlashCommand;
}

// 【補足】1 つのコマンドから、正式名・表示名・別名をそれぞれ候補として取り出す。
function collectCandidates(cmd: SlashCommand): Candidate[] {
  const candidates: Candidate[] = [
    { text: cmd.name, tier: CANDIDATE_TIERS.indexOf('name'), command: cmd },
  ];

  if (cmd.displayName) {
    candidates.push({
      text: cmd.displayName,
      tier: CANDIDATE_TIERS.indexOf('displayName'),
      command: cmd,
    });
  }

  for (const alt of cmd.altNames ?? []) {
    candidates.push({
      text: alt,
      tier: CANDIDATE_TIERS.indexOf('altName'),
      command: cmd,
    });
  }

  // A candidate containing whitespace (e.g. an MCP prompt's
  // "server:prompt (MCP)" displayName) would be split into two tokens once
  // inserted, so it can never be a valid completion target. `/` is excluded for
  // the same reason plus one more: the ghost and the dropdown stay disjoint
  // only because no candidate can match a token that starts with `/`, and
  // loaders pass display names through unvalidated. The same command's
  // canonical name is still a candidate.
  // MCP プロンプトの表示名など、空白を含む候補は挿入後に二つのトークンに分かれるため対象にできない。
  // / も同じ理由で除外する。
  // 加えて、表示名は読み込み時に検証されず、/ で始まるトークンに候補が一致しないことが、行内補完と候補一覧を分ける前提になっている。
  // 同じコマンドの正式名は引き続き候補にする。
  return candidates.filter((candidate) => !/[\s/]/.test(candidate.text));
}

/**
 * Longest common prefix, compared by code point rather than code unit.
 *
 * Command names come from directory names and may contain astral characters;
 * a code-unit comparison could stop between a surrogate pair and produce a
 * token containing half of one.
 */
// 最長共通接頭辞はコードポイント単位で比較する。
// コマンド名はディレクトリ名に由来し、補助平面の文字を含むことがある。
// UTF-16 コード単位で比較すると、サロゲートペアの途中で切れたトークンを作り得る。
function longestCommonPrefix(values: readonly string[]): string {
  if (values.length === 0) {
    return '';
  }
  let prefix = [...values[0]];
  for (let i = 1; i < values.length && prefix.length > 0; i++) {
    const chars = [...values[i]];
    let shared = 0;
    while (
      shared < prefix.length &&
      shared < chars.length &&
      prefix[shared] === chars[shared]
    ) {
      shared++;
    }
    prefix = prefix.slice(0, shared);
  }
  return prefix.join('');
}

/**
 * Finds the ghost completion for a partial command name.
 *
 * Prefix-only by design: ghost text is a literal continuation of what the user
 * typed, so a fuzzy match's "completion" could not be appended to the input.
 * The dropdown keeps fuzzy search.
 *
 * When several commands match, the ghost is their longest common prefix rather
 * than a pick among them — asserting one name would be wrong far more often
 * than right for a catalog with many same-prefix skills. Only when the matches
 * share nothing at all does it fall back to naming the shortest one, so that a
 * short prefix still gets a hint instead of silence.
 *
 * Either way, a completion that several commands still share is reported as
 * non-unique, and the caller leaves the trailing space off.
 */
// 未完成のコマンド名を前方一致だけで補完する。
// 淡色の候補は入力済みテキストにそのまま続く必要があり、あいまい一致は候補一覧で扱う。
// 複数の候補がある場合は、一つを推測するよりも最長共通接頭辞を示す。
// 同じ接頭辞のスキルが多い一覧での誤選択を防ぐため。
// 共通して補える部分がまったくなければ、短い入力でも案内を出せるよう最短の名前を提示する。
// いずれも複数候補なら一意でないと伝え、末尾の空白は付けない。
export function findBestCommandGhostMatch(
  commands: readonly SlashCommand[],
  query: string,
): CommandGhostMatch | null {
  if (!query) {
    return null;
  }

  // 【補足】全体の手順:
  // 1. 非表示（hidden）でない全コマンドの候補から、大文字小文字を無視して query で始まるものを集める。
  // 2. 最も優先度の高い tier の候補だけに絞る。
  // 3. 同じコマンドの候補は最短の綴り 1 つに絞る。
  // 4. 残りが 1 つなら一意な補完、複数なら共通接頭辞、共通部分が無ければ最短の候補を一意でない補完として返す。
  const lowerQuery = query.toLowerCase();
  const matches: Candidate[] = [];

  for (const cmd of commands) {
    // Same filter the dropdown's fzf index uses.
    // 候補一覧の fzf インデックスと同じフィルター。
    if (cmd.hidden) {
      continue;
    }
    for (const candidate of collectCandidates(cmd)) {
      if (candidate.text.toLowerCase().startsWith(lowerQuery)) {
        matches.push(candidate);
      }
    }
  }

  if (matches.length === 0) {
    return null;
  }

  // Tier pruning has to happen before the common prefix is computed: mixing an
  // `ab-name` (tier 0) with an `ab-display` (tier 1) would collapse to `ab-`
  // and quietly undo "name beats displayName".
  // 共通接頭辞を求める前に、一致の優先順位で候補を絞る。
  // 第 0 段階の ab-name と第 1 段階の ab-display を混ぜると ab- に縮まり、name を displayName に優先する規則が崩れる。
  const bestTier = Math.min(...matches.map((candidate) => candidate.tier));
  const bestTierMatches = matches.filter(
    (candidate) => candidate.tier === bestTier,
  );

  // One command must not compete with itself: `/tasks` carries altNames `bg`
  // and `background`, and letting both into the prefix computation would make
  // an unambiguous command look ambiguous. Shortest spelling wins per command.
  // 同じコマンドを別の候補として競合させない。
  // たとえば /tasks の別名 bg と background を両方使うと、一意に決まるコマンドが曖昧に見える。
  // コマンドごとに最短の綴りを使う。
  const byCommand = new Map<SlashCommand, Candidate>();
  for (const candidate of bestTierMatches) {
    const existing = byCommand.get(candidate.command);
    if (
      !existing ||
      candidate.text.length < existing.text.length ||
      (candidate.text.length === existing.text.length &&
        candidate.text.localeCompare(existing.text) < 0)
    ) {
      byCommand.set(candidate.command, candidate);
    }
  }
  const finalists = [...byCommand.values()];

  if (finalists.length === 1) {
    // Slice by typed length so the candidate's original casing is preserved —
    // the inserted token has to stay resolvable by findCommandByPart.
    // 入力した長さで切り出し、候補名の元の大文字・小文字を保つ。
    // 挿入したトークンを findCommandByPart で引き続き検索できるようにする。
    const { text } = finalists[0];
    const suffix = text.slice(query.length);
    return suffix ? { token: text, isUniqueMatch: true, suffix } : null;
  }

  // Compared case-sensitively: `DEPLOY-a` and `deploy-b` share no casing, so
  // there is nothing both of them agree on. `query` is ASCII (the trigger regex
  // says so), so slicing by its length is safe on the code-unit indexed string.
  // 大文字・小文字を区別して比較する。
  // DEPLOY-a と deploy-b は表記を共有しないため、一致する接頭辞はない。
  // query は起動条件の正規表現で ASCII に限定されるので、その長さをコード単位の位置として切り出せる。
  const sharedSuffix = longestCommonPrefix(
    finalists.map((candidate) => candidate.text.slice(query.length)),
  );
  if (sharedSuffix) {
    return {
      token: query + sharedSuffix,
      isUniqueMatch: false,
      suffix: sharedSuffix,
    };
  }

  // The matches diverge immediately (`/he` → help, herdr). Staying silent here
  // reads as a broken feature: measured against a real catalog it costs the
  // ghost two thirds of one-character prefixes. Offer the shortest match
  // instead — still flagged non-unique, so Tab inserts it without the trailing
  // space that would claim the token is finished.
  // /he に対する help と herdr のように、入力直後から候補が分かれる場合。
  // 何も出ないと故障に見え、実在の一覧で計測すると 1 文字入力の接頭辞の 3 分の 2 で候補を失う。
  // 代わりに最短の候補を一意でないと明示して提示し、Tab で採用しても、入力終了を示す空白は付けない。
  const shortest = finalists.reduce((best, candidate) =>
    candidate.text.length < best.text.length ||
    (candidate.text.length === best.text.length &&
      candidate.text.localeCompare(best.text) < 0)
      ? candidate
      : best,
  );
  // Sliced by typed length so the candidate keeps its own casing and stays
  // resolvable by findCommandByPart.
  // 入力した長さで切り出し、候補の大文字・小文字を保って findCommandByPart で引き続き検索できるようにする。
  const suffix = shortest.text.slice(query.length);
  return suffix
    ? { token: shortest.text, isUniqueMatch: false, suffix }
    : null;
}
