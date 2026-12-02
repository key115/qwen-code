/**
 * Command-prefix trigger for Aone CR comments. The platform's @mention
 * syntax is unverified (see the design doc's open questions), so v1
 * dispatches on configured prefixes — the convention the existing Aone
 * agent workflows already use (`force-review:`, `precheck_all`, ...).
 *
 * 日本語
 * Aone の CR コメント用のコマンド接頭辞トリガー。プラットフォームの @メンション構文は
 * 検証できていない（設計ドキュメントの未解決事項を参照）ため、v1 では設定された接頭辞で
 * 配信を判定する。これは既存の Aone エージェントワークフローがすでに使っている慣習
 * （`force-review:`、`precheck_all` など）に合わせたものである。
 */

// 【補足】このファイルの役割: コメント本文がトリガー接頭辞（例: "qwen:"）で始まるかの判定と、
// 設定値 triggerPrefixes の正規化・検証。
// 呼び出し元: packages/channels/aone/src/AoneAdapter.ts の dispatchEvent()（matchTrigger）、
// validateAoneConfig() と AoneChannel.connect()（normalizeTriggerPrefixes）。

export interface TriggerMatch {
  /** The configured prefix that matched (original spelling). （一致した設定上の接頭辞。設定時の綴りのまま。） */
  prefix: string;
  /** Comment body with the matched prefix stripped, ready as prompt text. （一致した接頭辞を取り除いたコメント本文。そのままプロンプト文として使える。） */
  text: string;
}

/**
 * Match a comment body against the trigger prefixes, case-insensitively.
 * The body is trimmed first; the matched prefix is stripped from the
 * prompt text (GitHub mention-strip precedent) so the instruction after
 * the prefix leads the text — slash-command dispatch and message routes
 * both key on the leading text.
 *
 * 日本語
 * コメント本文をトリガー接頭辞群と大文字小文字を区別せずに照合する。本文はまず前後の空白を
 * 取り除き、一致した接頭辞はプロンプト文から除去する（GitHub チャネルでメンションを除去する
 * 先例と同じ）。これにより接頭辞の後の指示が本文の先頭に来る。スラッシュコマンドの振り分けも
 * メッセージルートも先頭のテキストで判定するためである。
 * 【補足】例: prefixes=["qwen:"]、body="  QWEN: fix the typo" → { prefix: "qwen:", text: "fix the typo" }。
 * 最初に一致した接頭辞が採用されるので、配列の順序が優先順位になる。どれにも一致しなければ undefined。
 */
export function matchTrigger(
  body: string,
  prefixes: readonly string[],
): TriggerMatch | undefined {
  const trimmed = body.trim();
  const lower = trimmed.toLowerCase();
  for (const prefix of prefixes) {
    const lowered = prefix.toLowerCase();
    if (lowered.length > 0 && lower.startsWith(lowered)) {
      return { prefix, text: trimmed.slice(prefix.length).trimStart() };
    }
  }
  return undefined;
}

/**
 * Normalize the configured prefix list: an array of non-empty strings,
 * each trimmed. Throws with an actionable message otherwise. Shared by
 * the management descriptor's validateConfig and connect() so the UI and
 * the runtime cannot drift (GitHub validateRepoFilterConfig pattern).
 *
 * 日本語
 * 設定された接頭辞リストを正規化する: 空でない文字列の配列で、各要素の前後の空白を除去したもの。
 * 条件を満たさなければ、対処方法が分かるメッセージ付きで例外を投げる。管理画面の記述子の
 * validateConfig と connect() の両方から共有して使うことで、UI と実行時の検証が食い違わない
 * ようにしている（GitHub チャネルの validateRepoFilterConfig と同じパターン）。
 */
export function normalizeTriggerPrefixes(
  raw: unknown,
  channelName: string,
): string[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error(
      `triggerPrefixes for channel ${channelName} must be a non-empty array of comment prefixes (e.g. ["qwen:"]).`,
    );
  }
  const prefixes = raw.map((entry) => {
    if (typeof entry !== 'string' || entry.trim().length === 0) {
      throw new Error(
        `triggerPrefixes entries for channel ${channelName} must be non-empty strings.`,
      );
    }
    return entry.trim();
  });
  return prefixes;
}
