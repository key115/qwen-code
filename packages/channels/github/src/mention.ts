// 【補足】このファイルの役割: GitHub のコメント本文に含まれるボット宛てメンション（@ユーザー名）を
// 検出・除去する小さなユーティリティ。
// - testBotMention: 本文がボット宛てメンションを含むかを判定する。
//   GithubAdapter.ts（レガシーチャネル）と managed-github-adapter.ts の通知処理から呼ばれる。
// - stripBotMention: メンション部分を取り除いた本文をエージェントへ渡すために使う（GithubAdapter.ts）。
// packages/channels/gitlab/src/mention.ts にほぼ同一の実装がある
// （【推測】パッケージ間の依存を増やさないために複製している）。

// 【補足】正規表現のメタ文字（. * + ? ^ $ { } ( ) | [ ] \）をバックスラッシュでエスケープし、
// ユーザー名をリテラルとして RegExp に埋め込めるようにする（Java の Pattern.quote() に相当）。
export function escapeRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// 【補足】メンションの前後境界の条件。
// - 後読み（lookbehind）: @ の直前が空白・行頭・開き括弧類・コロン/セミコロン・引用符のときだけ一致させる。
//   これにより foo@bot のようなメールアドレス風の文字列を誤検出しない。
// - 先読み（lookahead）: ユーザー名の直後が英数字・_・/・- 以外か文字列末尾であること。
//   @bot-extra（別ユーザー）や @bot/team（チームメンション）を @bot と誤認しないため。
const MENTION_LOOKBEHIND = '(?<=\\s|^|[([{<:;"\'])';
const MENTION_LOOKAHEAD = '(?=[^a-zA-Z0-9_/-]|$)';

// 【補足】本文 text が @username 宛てのメンションを含むかを判定する。
// GitHub のユーザー名は大文字小文字を区別しないため 'i' フラグで照合する。
export function testBotMention(text: string, username: string): boolean {
  const re = new RegExp(
    `${MENTION_LOOKBEHIND}@${escapeRegex(username)}${MENTION_LOOKAHEAD}`,
    'i',
  );
  return re.test(text);
}

// 【補足】本文から @username のメンションをすべて（'g' フラグ）取り除いた文字列を返す。
// 前後の空白は残るため、整形（trim 等）は呼び出し側の責務。
export function stripBotMention(text: string, username: string): string {
  const re = new RegExp(
    `${MENTION_LOOKBEHIND}@${escapeRegex(username)}${MENTION_LOOKAHEAD}`,
    'gi',
  );
  return text.replace(re, '');
}
