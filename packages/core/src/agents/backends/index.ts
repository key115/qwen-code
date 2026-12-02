/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: agents/backends ディレクトリのバレル（barrel）ファイル。
// 表示バックエンド（プロセス内 / tmux / iTerm2）の型・実装クラスと、バックエンド選択関数
// detectBackend をまとめて再エクスポートし、外部は '…/agents/backends/index.js' だけを
// import すればよいようにする（Java のパッケージ公開 API をまとめるイメージ）。
// 主な利用元: packages/core/src/agents/index.ts と packages/core/src/agents/arena/index.ts が
// `export *` で再公開し、arena/ArenaManager.ts は '../index.js'（agents/index.ts）経由で detectBackend を import する。
// （CLI 側の useArenaInProcess.ts などは types.js / InProcessBackend.js を直接 import しており、
// このバレルは経由しない。）
// `export type { … }` は型だけを再エクスポートする構文で、実行時の JS には何も残らない
// （verbatimModuleSyntax 有効時は型と値の export を区別する必要がある）。
export { DISPLAY_MODE } from './types.js';
export type {
  Backend,
  DisplayMode,
  AgentSpawnConfig,
  AgentExitCallback,
  TmuxBackendOptions,
  InProcessSpawnConfig,
} from './types.js';
export { TmuxBackend } from './TmuxBackend.js';
export { ITermBackend } from './ITermBackend.js';
export { InProcessBackend } from './InProcessBackend.js';
export { detectBackend, type DetectBackendResult } from './detect.js';
