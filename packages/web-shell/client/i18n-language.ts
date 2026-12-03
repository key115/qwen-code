// 【補足】このファイルの役割: Web Shell がサポートする UI 言語の一覧と、その言語コードの型を定義する。
// client/i18n.tsx や client/i18n-zh-cn.ts などから参照される（日本語は未対応）。
// 【補足】`as const` で配列を readonly のリテラル型タプル（readonly ['en', 'zh-CN', 'zh-TW', 'ru']）として固定し、
// 下の `(typeof WEB_SHELL_LANGUAGES)[number]` で要素型 'en' | 'zh-CN' | 'zh-TW' | 'ru'（ユニオン型）を取り出す。
// Java なら enum を定義するところを、値の配列から型を導出することで一覧と型の二重管理を避けている。
export const WEB_SHELL_LANGUAGES = ['en', 'zh-CN', 'zh-TW', 'ru'] as const;

export type WebShellLanguage = (typeof WEB_SHELL_LANGUAGES)[number];
