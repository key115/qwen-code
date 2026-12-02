/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `@qwen-code/acp-bridge` パッケージのルート（"."）エントリー。
// 各モジュールの公開 API をまとめて再エクスポートする「バレル（barrel）」ファイル。
// - `export * from './x.js'` は x の名前付きエクスポートをすべて再公開する（Java には直接の
//   対応がない。パッケージの公開窓口をまとめる役割）。ESM なので import パスには `.js` 拡張子が必要。
// - package.json の `exports` には `./eventBus` などのサブパスもあり、
//   packages/cli の本番コードは評価コストを抑えるため個別サブパスから import することが多い。
// - internal/ 配下はここから再エクスポートせず、非公開扱い。
export * from './eventBus.js';
export * from './inMemoryChannel.js';
export * from './channel.js';
export * from './permission.js';
export * from './permissionMediator.js';
export * from './workspacePaths.js';
export * from './status.js';
export * from './bridgeErrors.js';
export * from './sessionArtifacts.js';
export * from './sessionAttachments.js';
export * from './bridgeTypes.js';
export * from './session-source.js';
export * from './session-startup-config.js';
export * from './bridgeOptions.js';
export * from './workflow-ancestor-trust.js';
export * from './prompt-ledger.js';
export * from './session-restore-timeout.js';
export * from './replayWindowLimits.js';
export * from './spawnChannel.js';
export * from './process-registry.js';
export * from './ndJsonStream.js';
export * from './bridgeClient.js';
export * from './bridge.js';
export * from './bridgeFileSystem.js';
export * from './generation-stream.js';

// 【補足】replay-summary.ts は全体ではなく summarizeReplay だけを選んで公開している。
export { summarizeReplay } from './replay-summary.js';
