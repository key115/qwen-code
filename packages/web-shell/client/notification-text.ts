/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: アシスタントの Markdown 応答を、ブラウザ通知（OS のデスクトップ通知）
// に表示できるプレーンテキストへ変換する。browser-turn-notifications.tsx が、ターン完了時の通知本文
// を作るために notificationExcerpt() を呼ぶ。通知には Markdown が描画されないので、記号を取り除く。

// 【補足】処理対象にする元テキストの最大長。長大な応答で正規表現処理が重くならないよう先頭だけ使う。
export const MAX_NOTIFICATION_SOURCE_LENGTH = 4096;

// 【補足】Markdown を行ごとのプレーンテキスト配列に変換する。主な処理:
// 1. 先頭 4096 文字に切り詰め、末尾がサロゲートペアの前半（\uD800-\uDBFF）で切れていたら除去
//    （絵文字などが半端に残って文字化けしないように）
// 2. ``` / ~~~ のコードフェンス行自体は捨て、フェンス内の行は加工せずそのまま残す
//    （閉じフェンスは開きと同じ記号で同じ長さ以上、かつ後ろに情報文字列が無い行）
// 3. フェンス外では水平線（---）を捨て、見出し #・引用 >・箇条書き記号・番号付きリストの接頭辞を除く
// 4. インラインコード `x` はバッククォートだけ外し、リンク/画像 [label](url) はラベルだけ残し、
//    **太字** と ~~取り消し線~~ の記号を外す
// 5. 制御文字・ゼロ幅文字・双方向制御文字（表示偽装に使われうる）を空白にし、連続空白を 1 つにまとめる
// 6. 空になった行は捨てる
export function notificationTextLines(text: string): string[] {
  const lines: string[] = [];
  // 【補足】現在開いているコードフェンスの記号列（例: "```"）。undefined ならフェンス外。
  let fence: string | undefined;
  for (const raw of text
    .slice(0, MAX_NOTIFICATION_SOURCE_LENGTH)
    .replace(/[\uD800-\uDBFF]$/, '')
    .split('\n')) {
    const delimiter = raw.match(/^\s*(`{3,}|~{3,})([^`~]*)$/);
    if (delimiter && !fence) {
      fence = delimiter[1];
      continue;
    }
    if (
      delimiter &&
      fence &&
      delimiter[1].startsWith(fence) &&
      !delimiter[2].trim()
    ) {
      fence = undefined;
      continue;
    }
    if (!fence && /^\s*---+\s*$/.test(raw)) continue;
    const content = fence
      ? raw
      : raw
          .replace(/^\s{0,3}(?:#{1,6}|>|[-*+]|\d+\.)\s+/, '')
          .split(/(`+[^`]*`+|!?\[[^\u005b\u005d]*\]\([^()]*\))/g)
          .map((part) =>
            part.startsWith('`') && part.endsWith('`')
              ? part.replace(/^`+|`+$/g, '')
              : part
                  .replace(
                    /!?\[([^\u005b\u005d]*)\]\([^()]*\)/g,
                    (_match, label: string) =>
                      label.replace(/(`+)(.*?)\1/g, '$2'),
                  )
                  .replace(/(\*\*|~~)(.*?)\1/g, '$2'),
          )
          .join('');
    const plain = content
      .replace(/[\p{Cc}\u200B\u200E\u200F\u202A-\u202E\u2066-\u2069]/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (plain) lines.push(plain);
  }
  return lines;
}

// 【補足】通知本文用の抜粋を作る。全行を空白でつなぎ、limit 文字を超える場合は末尾を「…」にする。
export function notificationExcerpt(text: string, limit: number): string {
  const plain = notificationTextLines(text).join(' ');
  // 【補足】Array.from(文字列) はコードポイント単位で分割する（.length や slice は UTF-16 単位で、
  // 絵文字を途中で切ってしまうため）。
  const chars = Array.from(plain);
  return chars.length > limit
    ? chars.slice(0, limit - 1).join('') + '…'
    : plain;
}
