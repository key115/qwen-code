/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Resolve the operator's UI language to the prompt language the shared
 * bound-event contract carries. Kept import-free so both the channel worker
 * and the daemon's serve root can read it without pulling the channel
 * runtime's dependency chain into the serve fast path.
 *
 * 日本語
 * 操作者の UI 言語設定を、共有の bound-event 契約（チャネル連携のイベント仕様）が運ぶプロンプト言語へ変換する。
 * import を持たない形にしてあるので、チャネルワーカーとデーモンの serve ルートの両方から、
 * チャネルランタイムの依存チェーンを serve の高速パス（fast path）に引き込まずに読み込める。
 *
 * 【補足】このファイルの役割: 言語設定値を 'en' | 'zh' の 2 値に正規化するだけの小さなユーティリティ。
 * 呼び出し元: commands/channel/start.ts、commands/channel/daemon-worker.ts（settings.merged.general?.language を渡す）、
 * serve/run-qwen-serve.ts。戻り値型 `'en' | 'zh'` は文字列リテラルのユニオン型で、Java の enum に近い制約を型だけで表す。
 * 文字列以外（undefined など）は 'en'。`_` を `-` に置換・小文字化したうえで、'zh'・'zh-xx'・'chinese'・'中文' を中国語とみなす。
 * 日本語（'ja' など）を含むその他の値はすべて 'en' になる点に注意。
 */
export function resolveChannelLocale(value: unknown): 'en' | 'zh' {
  if (typeof value !== 'string') return 'en';
  const language = value.trim().replaceAll('_', '-').toLowerCase();
  return language === 'zh' ||
    language.startsWith('zh-') ||
    language === 'chinese' ||
    language === '中文'
    ? 'zh'
    : 'en';
}
