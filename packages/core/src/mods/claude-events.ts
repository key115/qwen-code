/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Mod（Claude Code 互換の拡張機能）が登録しうるイベント名の一覧。
// Qwen がまだ実行しないイベントへの登録は読み飛ばしつつ、存在しない（綴り間違いの）
// イベント名はエラーにするための「既知イベント」リスト。
// - CLAUDE_CODE_EVENTS_VERSION: このリストが準拠する Claude Code のバージョン。
//   packages/core/src/mods/mod-worker.ts で Mod 側へ通知するバージョン情報に使われる。
// - CLAUDE_CODE_EVENTS: "namespace.name" 形式（例: "tool.call"）に展開した全イベント名。
//   packages/core/src/mods/guest.ts でゲスト（Mod 実行環境）側のコードに埋め込まれる。
export const CLAUDE_CODE_EVENTS_VERSION = '2.1.332';

// Claude Code's engine events, `$` API events and `classic.*` settings hook
// events, so registrations for events Qwen does not run yet can be skipped
// while misspelled names are still rejected.
//
// 日本語
// Claude Code のエンジンイベント、`$` API イベント、`classic.*`（設定ファイルのフック）イベント。
// Qwen がまだ実行しないイベントへの登録は読み飛ばせるようにしつつ、綴りを間違えた名前は
// 引き続き拒否できるようにするための一覧。
// 【補足】キーが名前空間（namespace）、値がその名前空間内のイベント名の配列。
const eventsByNamespace: Record<string, readonly string[]> = {
  agent: ['call', 'limits', 'list', 'offer', 'register', 'report', 'spawn'],
  attribution: ['text'],
  audio: ['play', 'speak'],
  classic: [
    'ConfigChange',
    'CwdChanged',
    'DirectoryAdded',
    'Elicitation',
    'ElicitationResult',
    'FileChanged',
    'InstructionsLoaded',
    'MessageDisplay',
    'Notification',
    'PermissionDenied',
    'PermissionRequest',
    'PostCompact',
    'PostModelSwitch',
    'PostToolBatch',
    'PostToolUse',
    'PostToolUseFailure',
    'PreCompact',
    'PreModelSwitch',
    'PreSkillShellCommand',
    'PreToolUse',
    'SessionEnd',
    'SessionStart',
    'Setup',
    'Stop',
    'StopFailure',
    'SubagentStart',
    'SubagentStop',
    'TaskCompleted',
    'TaskCreated',
    'TeammateIdle',
    'UserPromptExpansion',
    'UserPromptSubmit',
    'WorktreeCreate',
    'WorktreeRemove',
  ],
  clock: ['after', 'every', 'now', 'sleep'],
  command: ['describe', 'list', 'register', 'run'],
  config: ['describe', 'list', 'set'],
  engine: ['create'],
  env: ['get', 'set'],
  fs: ['ancestors', 'exists', 'list', 'read', 'stat', 'write'],
  http: ['fetch'],
  mcp: ['call', 'connect'],
  model: ['classify', 'complete', 'fork'],
  plugin: ['register'],
  process: ['hookEnv', 'run', 'spawn'],
  prompt: [
    'attachment',
    'autocomplete',
    'change',
    'compose',
    'context',
    'edit',
    'fill',
    'mention',
    'paint',
    'read',
    'section',
    'submit',
    'suggest',
  ],
  session: [
    'append',
    'attach',
    'authorize',
    'compact',
    'cwd',
    'detach',
    'end',
    'id',
    'identity',
    'info',
    'machine',
    'measure',
    'messages',
    'model',
    'receive',
    'redact',
    'repo',
    'root',
    'send',
    'start',
    'stop',
    'surface',
    'surfaces',
    'turns',
    'usage',
    'version',
  ],
  settings: ['read'],
  skill: ['prompt'],
  state: ['get', 'set'],
  store: ['delete', 'get', 'keys', 'set'],
  telemetry: ['log', 'mark'],
  theme: ['clear', 'set'],
  tool: [
    'call',
    'check',
    'describe',
    'judge',
    'list',
    'offer',
    'register',
    'run',
  ],
  turn: ['abort', 'complete', 'start', 'step'],
  ui: [
    // Gone in 2.1.332; kept so a Mod written for 2.1.318–2.1.331 still loads.
    // （日本語: 2.1.332 で廃止。2.1.318〜2.1.331 向けに書かれた Mod が引き続き読み込めるよう残している。
    // 【補足】直下の 'backdrop' を指すと思われる【推測】）
    'backdrop',
    'blit',
    'cancelNotify',
    'close',
    'copy',
    'fault',
    'focus',
    'input',
    'invalidate',
    'log',
    'message',
    'notice',
    'notify',
    'offer',
    'open',
    'panes',
    'place',
    'pointer',
    'press',
    'render',
    'resolve',
    'scroll',
    'select',
    'selection',
    'status',
    'tip',
    'toast',
    'view',
  ],
  vcs: ['detect', 'diff', 'isolate', 'list', 'release', 'status'],
  wasm: ['compile'],
};

// 【補足】Object.entries で [名前空間, 名前配列] の組を取り出し、flatMap で
// "namespace.name" の 1 次元配列に展開する。
export const CLAUDE_CODE_EVENTS: readonly string[] = Object.entries(
  eventsByNamespace,
).flatMap(([namespace, names]) => names.map((name) => `${namespace}.${name}`));
