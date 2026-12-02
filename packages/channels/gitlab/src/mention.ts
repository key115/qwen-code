// 【補足】このファイルの役割: GitLab のコメント本文中にあるボット宛て @メンション（例: `@qwen-bot`）を
// 検出・除去する小さなユーティリティ。packages/channels/gitlab/src/GitlabAdapter.ts の
// buildEnvelope() から呼ばれ、isMentioned の判定と、エージェントに渡す本文からのメンション除去に使われる。
// 単体テストは同ディレクトリの mention.test.ts。

// 【補足】ユーザー名を正規表現の中にリテラルとして埋め込むため、正規表現の特殊文字（. * + ? ^ $ { } ( ) | [ ] \）
// を `\` でエスケープする。`$&` は「マッチした文字列そのもの」を表す置換パターン。
export function escapeRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// 【補足】メンションの前後境界の条件（正規表現の後読み・先読み）:
//   - 後読み（lookbehind）: `@` の直前が空白・行頭・開き括弧類や `:` `;` 引用符のいずれか。
//     これで `foo@bot`（メールアドレス等）を誤検出しない。
//   - 先読み（lookahead）: ユーザー名の直後が英数字・`_` `.` `/` `-` 以外か文字列末尾。
//     これで `@bot2` や `@bot/project`（別ユーザー名・パス）を `@bot` と誤認しない。
// 後読み・先読みは「条件を確認するだけで文字を消費しない」ため、除去時に前後の区切り文字は残る。
const MENTION_LOOKBEHIND = '(?<=\\s|^|[([{<:;"\'])';
const MENTION_LOOKAHEAD = '(?=[^a-zA-Z0-9_./-]|$)';

// 【補足】本文に `@<username>` が（大文字小文字を区別せず、'i' フラグ）含まれていれば true。
export function testBotMention(text: string, username: string): boolean {
  const re = new RegExp(
    `${MENTION_LOOKBEHIND}@${escapeRegex(username)}${MENTION_LOOKAHEAD}`,
    'i',
  );
  return re.test(text);
}

// 【補足】本文中の `@<username>` をすべて（'g' フラグ）大文字小文字を区別せず削除した文字列を返す。
// 前後の空白は残るため、例えば "@bot please fix" は " please fix" になる（トリムはしない）。
export function stripBotMention(text: string, username: string): string {
  const re = new RegExp(
    `${MENTION_LOOKBEHIND}@${escapeRegex(username)}${MENTION_LOOKAHEAD}`,
    'gi',
  );
  return text.replace(re, '');
}
