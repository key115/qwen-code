// 【補足】このファイルの役割: services/voice-keyterms.ts の内容をそのまま再エクスポートする薄い窓口（barrel）。
// 中身は buildVoiceKeyterms()（音声認識の精度を上げるため、固有名詞などのキーワード（keyterms）一覧を設定から組み立てる関数）。
// UI 層（ui/ 配下）のコードが services/ の実装に直接依存せず、`ui/voice/` からまとめて import できるようにしている。
// `export * from` は Java にない ESM 構文で、指定モジュールの名前付きエクスポートをすべて転送する（default は対象外）。
export * from '../../services/voice-keyterms.js';
