// 【補足】このファイルの役割: selectionClipboard.ts の「transcript ビルド用の差し替え版（stub）」。
// vite.lib.config.ts の TRANSCRIPT_STUBS で、`/export html` に埋め込む読み取り専用 transcript
// レンダラーのビルド時だけ selectionClipboard.ts をこのファイルに置き換える。
// 本物は選択範囲を Markdown に変換する重い処理を含むが、transcript では選択メニューが使われないため、
// バイト数予算（web-templates がビルド時に強制）を守る目的で最小実装に差し替えている。
// AssistantMessage.tsx が import する getSelectedReplyText だけを提供する（「テキストとしてコピー」で使用）。

// 【補足】要素のテキスト全体を返し、前後の改行だけを取り除く。本物は (body, range) を受け取り
// 選択範囲を見るが、ここでは range 引数を宣言していない。差し替えはビルド時（型チェック後）に行われ、
// JavaScript は余分な実引数を単に無視するので、AssistantMessage.tsx 側の getSelectedReplyText(body, range)
// という呼び出しのままで動く。
export function getSelectedReplyText(body: HTMLElement): string {
  return (body.textContent ?? '').replace(/^\n+|\n+$/g, '');
}
