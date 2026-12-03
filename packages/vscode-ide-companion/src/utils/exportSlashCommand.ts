/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// - VS Code 拡張のチャット入力で使う `/export` スラッシュコマンドの定義（名前・説明・対応形式）。
// - 拡張側で独自に処理するコマンドなので、CLI へは送らず
//   packages/vscode-ide-companion/src/services/sessionExportService.ts の parseExportSlashCommand() で解釈する。
// - vscode や Node.js の API に依存しない、純粋な定数・関数だけを置いている。
export const EXPORT_PARENT_COMMAND_NAME = 'export' as const;

export const EXPORT_PARENT_COMMAND_DESCRIPTION =
  'Export current session to a file. Available formats: html, md, json, jsonl.';

export const EXPORT_SESSION_FORMATS = ['html', 'md', 'json', 'jsonl'] as const;

// 【補足】`as const` で配列を readonly のリテラル型タプルにし、`(typeof 配列)[number]` で要素型を取り出す。
// 結果は 'html' | 'md' | 'json' | 'jsonl' のユニオン型になり、配列と型の定義を一か所にまとめられる
// （Java なら enum を作るところ）。
export type SessionExportFormat = (typeof EXPORT_SESSION_FORMATS)[number];

export const EXPORT_SUBCOMMAND_SPECS: ReadonlyArray<{
  name: SessionExportFormat;
  description: string;
}> = [
  { name: 'html', description: 'Export session to HTML format' },
  { name: 'md', description: 'Export session to markdown format' },
  { name: 'json', description: 'Export session to JSON format' },
  {
    name: 'jsonl',
    description: 'Export session to JSONL format (one message per line)',
  },
];

// 【補足】型ガード: 任意の文字列が対応形式のどれかなら true を返し、以降は SessionExportFormat として扱える。
export function isSessionExportFormat(
  value: string,
): value is SessionExportFormat {
  return EXPORT_SESSION_FORMATS.includes(value as SessionExportFormat);
}

// 【補足】`/export` だけが入力されたときのエラーメッセージ（利用可能なサブコマンドの一覧付き）を作る。
export function getExportSubcommandRequiredMessage(): string {
  const availableLines = EXPORT_SUBCOMMAND_SPECS.map(
    (subcommand) => `  - ${subcommand.name}: ${subcommand.description}`,
  );
  return `Command '/${EXPORT_PARENT_COMMAND_NAME}' requires a subcommand. Available:\n${availableLines.join('\n')}`;
}
