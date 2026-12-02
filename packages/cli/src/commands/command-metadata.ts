/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `qwen mcp` や `qwen channel` などトップレベルのサブコマンドの
// 「名前・別名・説明文」だけを集めた軽量な定義表。
// - register-top-level-commands.ts の registerTopLevelCommands() が使う。実行されるコマンド名が
//   コマンドライン引数に含まれない場合、コマンド本体のモジュールを import せず、この表の情報だけで
//   yargs にダミー登録する（ヘルプ表示用）。これにより CLI 起動時の読み込みを減らす（遅延読み込み、lazy loading）。
// - 各コマンドの実装ファイル（mcp.ts, channel.ts, sessions.ts など）も ...commandMetadata.xxx で同じ値を使い、
//   定義を一か所にまとめている。
// - 末尾の as const により、値が readonly のリテラル型として推論される（例: command の型は string ではなく 'mcp'）。
export const commandMetadata = {
  mcp: {
    command: 'mcp',
    describe: 'Manage MCP servers',
  },
  memory: {
    command: 'memory',
    describe: 'Preview and import external memories',
  },
  extensions: {
    command: 'extensions <command>',
    describe: 'Manage Qwen Code extensions.',
  },
  // 【補足】auth コマンドは機能が削除済みで、説明文にも (removed) とある。auth-command-metadata.ts も参照。
  auth: {
    command: 'auth',
    describe: 'Configure authentication (removed)',
  },
  hooks: {
    command: 'hooks',
    aliases: ['hook'],
    describe: 'Manage Qwen Code hooks (use /hooks in interactive mode).',
  },
  channel: {
    command: 'channel',
    describe: 'Manage messaging channels (Telegram, Discord, etc.)',
  },
  board: {
    command: 'board',
    describe: 'Share work with other agents through a board',
  },
  serve: {
    command: 'serve',
    describe:
      'Run Qwen Code as a local HTTP daemon (Stage 1 experimental: --http-bridge)',
  },
  daemon: {
    command: 'daemon',
    describe: 'Inspect and control local qwen serve daemons',
  },
  attach: {
    command: 'attach',
    describe: 'Attach a terminal to a running daemon session',
  },
  sessions: {
    command: 'sessions',
    describe: 'Manage Qwen Code sessions',
  },
  agents: {
    command: 'agents',
    describe: 'Session agents: join a coordinator as a runtime',
  },
  batch: {
    command: 'batch',
    describe: 'Run many independent requests through the DashScope Batch API',
  },
  update: {
    command: 'update',
    describe: 'Check for Qwen Code updates and install if available',
  },
  // 【補足】yargs の書式で <x> は必須引数、[x] は省略可能、... は可変長（複数値を配列で受け取る）を表す。
  sandbox: {
    command: 'sandbox [cmd...]',
    describe:
      'Inspect tool confinement, verify it, or run one confined command',
  },
} as const;
