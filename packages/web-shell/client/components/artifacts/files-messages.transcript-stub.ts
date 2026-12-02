// 【補足】このファイルの役割: files-messages.ts の「空」差し替え版（スタブ）。
// packages/web-shell/vite.lib.config.ts の TRANSCRIPT_STUBS で、transcript（読み取り専用の会話ログ表示）用
// ビルドのときだけ files-messages.ts がこのファイルに置き換えられる。transcript レンダラーは
// `/export html` で出力される HTML 全体に埋め込まれ、バイト数の上限があるため、
// transcript では描画されないファイルブラウザー用の文言を空オブジェクトにして容量を削っている。
// エクスポートする名前は本体と同じにする必要がある（import 側を変えずに差し替えるため）。
export const FILES_MESSAGES_EN = {};
export const FILES_MESSAGES_ZH = {};
export const FILES_MESSAGES_RU = {};
