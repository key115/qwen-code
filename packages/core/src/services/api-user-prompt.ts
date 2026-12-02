/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Content } from '@google/genai';
import {
  AUTO_MEMORY_SNAPSHOT_METADATA,
  getStartupContextLength,
  isSystemReminderContent,
  SYSTEM_REMINDER_OPEN,
  SYSTEM_REMINDER_CLOSE,
  TASK_NOTIFICATION_CLOSE,
  TASK_NOTIFICATION_OPEN,
} from '../core/environmentContext.js';
import { isClearedMediaPlaceholder } from './microcompaction/microcompact.js';

// 【補足】このファイルの役割: 会話の巻き戻し（rewind）機能のために、モデル送信用の会話履歴（API history、
// Gemini 形式の Content[]）の中から「本物のユーザープロンプト」のエントリを判定・計数し、
// N 番目のターンの切り詰め位置（cut point）を求める共通ロジック。
// API history の 'user' ロールには、ツール結果（functionResponse）、起動時コンテキスト、<system-reminder>、
// バックグラウンドタスク通知などユーザーが入力していない「構造上のエントリ」も混ざるため、それらを除外して数える必要がある。
// 呼び出し元: packages/cli/src/ui/utils/historyMapping.ts（TUI の巻き戻し）、
// packages/cli/src/ui/opentui/session-rewind-model.ts（OpenTUI）、core の index.ts 経由で ACP 側の巻き戻し。

// 【補足】text が open タグで始まり、末尾の空白を除いて close タグで終わるか（タグで包まれた文字列か）を判定する。
function isWrappedText(text: string, open: string, close: string): boolean {
  return text.startsWith(open) && text.trimEnd().endsWith(close);
}

/**
 * Whether `content` is a delivered automatic notification turn: every text
 * part is a per-turn `<system-reminder>` or a `<task-notification>` envelope,
 * and at least one part is an envelope.
 *
 * The reminder allowance is what separates this from the cold-projection trim
 * in `turn-interruption.ts`: a DELIVERED ACP notification turn lands in
 * history as one entry (`[...systemReminders, ...notificationParts]`), so
 * requiring bare envelopes only would miss every notification delivered while
 * plan mode / an output style / an active todo chain had a reminder attached.
 *
 * `excludeTextPart`'s any-part semantics cannot substitute here: a mid-turn
 * notification drain merges envelope parts into a GENUINE user message, and
 * that mixed entry must keep its rewind ordinal.
 *
 * 日本語
 * `content` が配信済みの自動通知ターンかどうか: すべてのテキストパートがターンごとの `<system-reminder>`
 * または `<task-notification>` エンベロープ（包み）であり、少なくとも 1 つはエンベロープであること。
 *
 * リマインダーを許容している点が、`turn-interruption.ts` の cold-projection 用トリム処理との違いである。
 * 配信済みの ACP 通知ターンは 1 エントリ（`[...systemReminders, ...notificationParts]`）として履歴に入るため、
 * 「エンベロープ単体のみ」を条件にすると、プランモード／出力スタイル／進行中の todo チェーンでリマインダーが
 * 付いていたときに配信された通知をすべて見逃してしまう。
 *
 * `excludeTextPart` の「いずれかのパートが該当すれば除外」という意味論では代用できない: ターン途中の通知の
 * 吐き出し（drain）はエンベロープパートを本物のユーザーメッセージに合流させるので、その混在エントリは
 * 巻き戻しの序数（何番目のターンか）を保持しなければならない。
 * 【補足】自動メモリのスナップショット用パート（AUTO_MEMORY_SNAPSHOT_METADATA 付き）は判定対象外として読み飛ばす。
 */
function isDeliveredNotificationTurn(content: Content): boolean {
  let sawEnvelope = false;
  for (const part of content.parts ?? []) {
    if (part.partMetadata?.[AUTO_MEMORY_SNAPSHOT_METADATA] === true) continue;
    if (!('text' in part) || typeof part.text !== 'string') return false;
    if (
      isWrappedText(part.text, TASK_NOTIFICATION_OPEN, TASK_NOTIFICATION_CLOSE)
    ) {
      sawEnvelope = true;
    } else if (
      !isWrappedText(part.text, SYSTEM_REMINDER_OPEN, SYSTEM_REMINDER_CLOSE)
    ) {
      return false;
    }
  }
  return sawEnvelope;
}

/**
 * Options for {@link isApiUserPrompt}.
 *
 * Rewind works by counting user prompts in the model history and cutting at
 * the n-th one. Each rewind surface used to carry its own copy of that
 * classifier, and the copies drifted: the ACP twin grew a todo-stop-guard
 * exclusion the TUI twin never got, and the TUI twin grew a cleared-media
 * exclusion the ACP twin must not have. Drift between them is its own
 * regression class — a boundary counted under one rule and applied under
 * another silently truncates the wrong turn.
 *
 * The two surviving differences are real, so they live here as options rather
 * than as separate implementations: a change to the shared part cannot land on
 * one surface only, and each divergence has to be opted into by name.
 *
 * 日本語
 * {@link isApiUserPrompt} のオプション。
 *
 * 巻き戻しは、モデル履歴中のユーザープロンプトを数えて n 番目で切ることで動作する。以前は巻き戻しを行う各画面
 * （surface）がこの判定器のコピーをそれぞれ持っており、コピー同士が乖離していった: ACP 版には TUI 版に無い
 * todo-stop-guard の除外が加わり、TUI 版には ACP 版が持ってはいけない「消去済みメディア」の除外が加わった。
 * 両者の乖離はそれ自体が独立した退行（regression）の原因になる — あるルールで数えた境界を別のルールで適用すると、
 * 誤ったターンが黙って切り詰められる。
 *
 * 残っている 2 つの違いは本当に必要なものなので、別実装ではなくここでオプションとして持つ: 共通部分の変更が
 * 片方の画面にだけ入ることはなくなり、各差異は名前付きで明示的に選択（opt-in）しなければならない。
 */
export interface ApiUserPromptOptions {
  /**
   * Exclude entries whose only text is a microcompaction media-clear
   * placeholder (`[Old inline media cleared: …]`).
   *
   * TUI rewind sets this: `/compress-fast` rewrites a media-only user entry's
   * inlineData parts into text placeholders, and a media-only entry never
   * produced a visible TUI user turn, so counting it desynchronizes the API
   * prompt count from the UI turn count and truncates one turn early.
   *
   * ACP rewind must NOT set it: ACP maps against per-prompt file-history
   * snapshots, which ARE created for media-only prompts, so a cleared entry
   * still occupies an ordinal on that surface.
   *
   * Matching is on the FULL generated placeholder shape, so a genuine prompt
   * that merely begins with the prefix keeps counting. A prompt whose entire
   * text equals a generated placeholder is indistinguishable from a cleared
   * entry once serialized, and this classifier drops it — a known, still-open
   * limitation, pinned as a loud rewind block by `historyMapping.test.ts`.
   * Disambiguating it durably needs a structural sentinel on cleared parts;
   * the prompt-identity anchoring tracked in #9437 is the intended fix.
   *
   * 日本語
   * テキストがマイクロコンパクション（microcompaction）のメディア消去プレースホルダー
   * （`[Old inline media cleared: …]`）だけのエントリを除外する。
   *
   * TUI の巻き戻しはこれを設定する: `/compress-fast` はメディアのみのユーザーエントリの inlineData パートを
   * テキストのプレースホルダーに書き換えるが、メディアのみのエントリは TUI 上に見えるユーザーターンを生まないため、
   * これを数えると API 側のプロンプト数と UI のターン数がずれ、1 ターン早く切り詰めてしまう。
   *
   * ACP の巻き戻しはこれを設定してはならない: ACP はプロンプトごとのファイル履歴スナップショットと対応付けており、
   * スナップショットはメディアのみのプロンプトにも作られるので、消去済みエントリもその画面では序数を 1 つ占める。
   *
   * 判定は生成されるプレースホルダーの「完全な形」で行うため、単にその接頭辞で始まるだけの本物のプロンプトは
   * 数えられ続ける。テキスト全体が生成プレースホルダーと完全に一致するプロンプトは、シリアライズ後は消去済み
   * エントリと区別できず、この判定器は除外してしまう — 既知の未解決の制限であり、`historyMapping.test.ts` で
   * 明示的な巻き戻し拒否として固定されている。恒久的に区別するには消去済みパートに構造的な目印（sentinel）が必要で、
   * #9437 で追跡しているプロンプト同一性によるアンカー付けが本来の修正である。
   */
  excludeClearedMediaPlaceholders?: boolean;

  /**
   * Exclude entries carrying a text part this predicate accepts.
   *
   * ACP rewind passes its todo-stop-guard classifier: the guard's synthetic
   * continuation prompts are injected as user entries but are not turns a
   * client can rewind to, so counting them would shift every ordinal.
   *
   * 日本語
   * この述語（predicate）が受け入れるテキストパートを持つエントリを除外する。
   *
   * ACP の巻き戻しは todo-stop-guard の判定器を渡す: ガードが生成する合成の継続プロンプトはユーザーエントリとして
   * 注入されるが、クライアントが巻き戻せるターンではないので、数えるとすべての序数がずれてしまう。
   */
  excludeTextPart?: (text: string) => boolean;

  /**
   * Exclude delivered background-notification turns: user entries whose text
   * parts are all per-turn `<system-reminder>`s or `<task-notification>`
   * envelopes, with at least one envelope (#9608).
   *
   * ACP rewind sets this: the daemon's notification drain sends
   * `[...systemReminders, ...notificationParts]` as one user entry that never
   * produced a client-visible turn or a per-prompt file-history snapshot, so
   * counting it inflates the rewindable count and shifts every cut point
   * after it.
   *
   * The TUI must NOT set it: there, queued notifications ride into history
   * inside the next genuine user message's parts, and such a mixed entry
   * fails the every-part predicate and stays counted — matching the visible
   * UI turn count.
   *
   * Residual, shape-only: a genuine prompt whose entire text IS a bare
   * envelope (the user pasted one) is indistinguishable once serialized and
   * gets dropped — the same accepted limitation `turn-interruption.ts`
   * documents for its shape-based fallback. Dropping fails closed only at the
   * tail, where `findApiRewindCutPoint` walks off the end and rewind refuses
   * to resolve the turn; mid-history every later ordinal shifts down one, so
   * turn N resolves to turn N+1's entry — a silently late boundary that
   * leaves the targeted turn in place. Cron/loop turns carry user-authored
   * prompt text with no envelope, so shape cannot separate them from real
   * prompts; they keep counting pending #9608's marking design call.
   *
   * 日本語
   * 配信済みのバックグラウンド通知ターンを除外する: テキストパートがすべてターンごとの `<system-reminder>` か
   * `<task-notification>` エンベロープで、少なくとも 1 つがエンベロープであるユーザーエントリ（#9608）。
   *
   * ACP の巻き戻しはこれを設定する: デーモンの通知吐き出し処理は `[...systemReminders, ...notificationParts]` を
   * 1 つのユーザーエントリとして送るが、これはクライアントに見えるターンもプロンプトごとのファイル履歴スナップショットも
   * 生まないので、数えると巻き戻し可能数が水増しされ、それ以降の切り位置がすべてずれる。
   *
   * TUI はこれを設定してはならない: TUI では、キューに溜まった通知は次の本物のユーザーメッセージのパートに
   * 同乗して履歴に入るため、その混在エントリは「全パートが該当」という条件を満たさず数えられ続け、
   * UI に見えるターン数と一致する。
   *
   * 形状だけに頼ることによる残存リスク: テキスト全体が裸のエンベロープである本物のプロンプト（ユーザーが貼り付けた等）は
   * シリアライズ後に区別できず除外される — `turn-interruption.ts` が形状ベースのフォールバックについて記している
   * のと同じ、受容済みの制限である。除外が安全側に倒れる（fail closed）のは末尾だけで、そこでは
   * `findApiRewindCutPoint` が末尾を越えて走査し、巻き戻しはターンの解決を拒否する。履歴の途中では後続の序数が
   * すべて 1 つずつ繰り下がるので、ターン N はターン N+1 のエントリに解決される — 対象ターンが残ったままになる、
   * 気づかれにくい「遅すぎる境界」である。cron/loop のターンはエンベロープ無しのユーザー作成プロンプトを運ぶため、
   * 形状では本物のプロンプトと区別できない。#9608 の目印付け設計の決定が出るまでは数えられ続ける。
   */
  excludeTaskNotifications?: boolean;
}

/**
 * The single classifier for "this API history entry is a user prompt", shared
 * by every rewind surface (TUI, OpenTUI, ACP).
 *
 * A user prompt is a `user` entry that is neither a tool result
 * (`functionResponse`) nor a structural `<system-reminder>` entry. A genuine
 * user turn that merely has a per-turn reminder prepended still has a
 * non-reminder prompt part, so it is NOT excluded.
 *
 * 日本語
 * 「この API 履歴エントリはユーザープロンプトである」を判定する唯一の判定器で、巻き戻しを行うすべての画面
 * （TUI、OpenTUI、ACP）で共有される。
 *
 * ユーザープロンプトとは、ツール結果（`functionResponse`）でも構造上の `<system-reminder>` エントリでもない
 * `user` エントリのこと。ターンごとのリマインダーが先頭に付いただけの本物のユーザーターンは、リマインダー以外の
 * プロンプトパートも持っているので除外されない。
 * 【補足】判定順序: role が user か → パートがあるか → ツール結果を含まないか → system-reminder のみでないか →
 * （オプション）通知ターンでないか → （オプション）除外テキストを含まないか → 最後に「自動メモリ以外の、
 * 空でないテキストパート（消去済みメディア除外オプションを考慮）」が 1 つでもあるか。
 */
export function isApiUserPrompt(
  content: Content,
  options?: ApiUserPromptOptions,
): boolean {
  if (content.role !== 'user') return false;
  if (!content.parts || content.parts.length === 0) return false;

  if (content.parts.some((part) => 'functionResponse' in part)) return false;

  // Structural, not real user prompts: the startup prelude and the
  // mid-history MCP added-tool reminders. Counting them would shift the
  // truncation index and silently drop a real turn's context.
  // 構造上のエントリで、本物のユーザープロンプトではない: 起動時の前置き（prelude）と、
  // 履歴途中に入る「MCP ツール追加」リマインダー。これらを数えると切り詰め位置がずれ、
  // 本物のターンのコンテキストが黙って失われる。
  if (isSystemReminderContent(content)) return false;

  if (
    options?.excludeTaskNotifications &&
    isDeliveredNotificationTurn(content)
  ) {
    return false;
  }

  const excludeTextPart = options?.excludeTextPart;
  if (
    excludeTextPart &&
    content.parts.some(
      (part) =>
        'text' in part &&
        typeof part.text === 'string' &&
        excludeTextPart(part.text),
    )
  ) {
    return false;
  }

  return content.parts.some((part) => {
    if (part.partMetadata?.[AUTO_MEMORY_SNAPSHOT_METADATA] === true)
      return false;
    if (!('text' in part) || !part.text) return false;
    return !(
      options?.excludeClearedMediaPlaceholders &&
      isClearedMediaPlaceholder(part.text)
    );
  });
}

/**
 * Model-history cut point for rewinding to `turnIndex` (0-based): the index of
 * the entry that starts that turn, so truncating to it keeps everything
 * before the turn's prompt.
 *
 * `turnIndex <= 0` returns the end of the startup context — rewinding to the
 * first turn keeps only the prelude. Returns -1 when the history holds fewer
 * user prompts than requested, e.g. the target turn was absorbed by chat
 * compression.
 *
 * One CLI-side walk is not yet delegated here and is a near-twin of this one,
 * so a change to the walk semantics below — `includeCompressed`, a new
 * structural entry kind to skip, the -1 convention — must also be reviewed
 * there when changing the positional walk:
 *
 * - `rewindApiCutPoint` (`ui/opentui/session-rewind-model.ts`) is 1-based and
 *   returns -1 for `occurrence <= 0`, where this function is 0-based and
 *   returns `startIndex` for `turnIndex <= 0`. They agree on the first turn
 *   only because nothing sits between the startup prelude and the first user
 *   prompt today.
 *
 * Live Ink resolves identities rather than using this walk.
 * `computeApiTruncationIndex` (`ui/utils/historyMapping.ts`) calls
 * `findApiHistoryPromptIndex`.
 *
 * 日本語
 * `turnIndex`（0 始まり）のターンへ巻き戻すときのモデル履歴の切り位置: そのターンを開始するエントリの
 * インデックスで、そこまで切り詰めればターンのプロンプトより前がすべて残る。
 *
 * `turnIndex <= 0` なら起動時コンテキストの終端を返す — 最初のターンへの巻き戻しは前置きだけを残す。
 * 履歴中のユーザープロンプトが要求数より少ない場合（例: 対象ターンがチャット圧縮に吸収された）は -1 を返す。
 *
 * CLI 側にまだここへ委譲されていない、ほぼ双子の走査処理が 1 つあるので、以下の走査の意味論
 * （`includeCompressed`、読み飛ばす構造エントリの種類の追加、-1 の約束事）を変えるときは、
 * そちらも合わせて見直さなければならない:
 *
 * - `rewindApiCutPoint`（`ui/opentui/session-rewind-model.ts`）は 1 始まりで `occurrence <= 0` のとき -1 を返す。
 *   一方この関数は 0 始まりで `turnIndex <= 0` のとき `startIndex` を返す。両者が最初のターンで一致するのは、
 *   現状、起動時の前置きと最初のユーザープロンプトの間に何も無いからにすぎない。
 *
 * ライブの Ink（TUI）はこの走査ではなく同一性（identity）で解決する。
 * `computeApiTruncationIndex`（`ui/utils/historyMapping.ts`）は `findApiHistoryPromptIndex` を呼ぶ。
 * 【補足】`apiHistory[index]!` の `!` は非 null アサーション（範囲内なので undefined にならないとコンパイラに伝える）。
 */
export function findApiRewindCutPoint(
  apiHistory: Content[],
  turnIndex: number,
  options?: ApiUserPromptOptions,
): number {
  const startIndex = getStartupContextLength(apiHistory, {
    includeCompressed: true,
  });
  if (turnIndex <= 0) return startIndex;

  let seen = 0;
  for (let index = startIndex; index < apiHistory.length; index++) {
    if (!isApiUserPrompt(apiHistory[index]!, options)) continue;
    if (seen === turnIndex) return index;
    seen += 1;
  }
  return -1;
}

/**
 * How many user prompts `apiHistory` holds after the startup context — the
 * number of turns a client may rewind to.
 *
 * 日本語
 * 起動時コンテキストより後に `apiHistory` が持つユーザープロンプトの数 — クライアントが巻き戻せるターン数。
 */
export function countApiUserPrompts(
  apiHistory: Content[],
  options?: ApiUserPromptOptions,
): number {
  const startIndex = getStartupContextLength(apiHistory, {
    includeCompressed: true,
  });
  let count = 0;
  for (let index = startIndex; index < apiHistory.length; index++) {
    if (isApiUserPrompt(apiHistory[index]!, options)) count += 1;
  }
  return count;
}
