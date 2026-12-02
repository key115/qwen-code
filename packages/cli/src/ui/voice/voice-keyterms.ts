// 【補足】このファイルの役割: services/voice-keyterms.ts の内容をそのまま再エクスポートする薄い窓口（barrel）。
// 中身は buildVoiceKeyterms()（音声認識の精度を上げるため、固有名詞などのキーワード（keyterms）一覧を設定やファイルから組み立てる関数）。
// 現時点でこのパスを import している箇所は見当たらない（services/voice-transcriber.ts は services/voice-keyterms.ts を直接使う）。
// 【推測】音声関連のコードを ui/voice/ から services/ へ移した際に、旧パスとの互換のために残した窓口。
// `export * from` は Java にない ESM 構文で、指定モジュールの名前付きエクスポートをすべて転送する（default は対象外）。
export * from '../../services/voice-keyterms.js';
