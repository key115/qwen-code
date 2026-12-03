/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: CLI UI の翻訳辞書のうち、入力欄まわりのステータス表示の文言（英語・基準言語）。
// 主なキーの分類:
// - status.permission.*: 権限モード名（permissionText.ts から参照）
// - status.codeMode.* / status.summary.*: コードモードやツール実行のサマリー表示。
//   末尾 .one / .many は単数形・複数形の出し分け（呼び出し側が件数で選ぶ）
// - status.hook.* / status.mcp.* / status.toast.* / composer.placeholder.*: フック・MCP 状態、通知、入力欄のプレースホルダー
// 英語辞書がキー集合の「正」であり、types.ts の UiMessageKey はこの辞書群のキーから自動生成される。
// 値の中の {name} はプレースホルダーで、表示時に i18n.get(key, { name: ... }) の引数で置き換わる。
// `as const` により各値が文字列リテラル型として固定され、キー名も型として利用できる。
// locales/en/index.ts で他の辞書と 1 つにマージされる。中国語版は locales/zh-CN/status.ts。
export const enStatus = {
  'status.codeMode.stillRunning': 'Script still running',
  'status.codeMode.completed': 'Completed',
  'status.codeMode.failed': 'Failed',
  'status.codeMode.incomplete': 'Incomplete',
  'status.codeMode.cancelled': 'Cancelled',
  'status.codeMode.timeout': 'Timed out',
  'status.codeMode.limit': 'Limit reached',
  'status.codeMode.queued': 'Queued',
  'status.codeMode.preparing': 'Preparing',
  'status.codeMode.approval': 'Awaiting approval',
  'status.codeMode.running': 'Running',
  'status.codeMode.matches.one': 'Found {count} candidate tool',
  'status.codeMode.matches.many': 'Found {count} candidate tools',
  'status.codeMode.noMatches': 'No matching tools found',
  'status.codeMode.calls.one': '{count} tool call',
  'status.codeMode.calls.many': '{count} tool calls',
  'status.codeMode.updated': '{count} updated',
  'status.codeMode.candidates': 'Candidate tools',
  'status.codeMode.omitted': 'Additional candidates omitted: {count}',
  'status.codeMode.output': 'Output',
  'status.codeMode.expand': '{shortcut} to expand script',
  'composer.placeholder.vimNormal': "  Press '{shortcut}' for NORMAL mode.",
  'composer.placeholder.vimInsert': "  Press '{shortcut}' for INSERT mode.",
  'composer.placeholder.shell': '  Type your shell command',
  'composer.placeholder.message': '  Type your message or @path/to/file',
  'composer.warning.contextLimit':
    'Context limit reached — compacting before sending. Use /compact or /clear if this keeps happening.',
  'status.hook.running.one': 'Running {event} hook…',
  'status.hook.running.many': 'Running {event} hooks… {settled}/{total}',
  'status.hook.elapsed': '{text} · Hook batch {seconds}s',
  'status.hook.message.one': '{message}…',
  'status.hook.message.many': '{message}… {settled}/{total}',
  'status.startup.preparing': 'Preparing project context…',
  'status.workflow.ignored':
    'Ultracode keyword ignored for this prompt · {shortcut} to undo',
  'status.workflow.requested':
    'Dynamic workflow requested for this turn · {shortcut} to ignore',
  'status.tip': 'Tip: {text}',
  'status.tip.btw':
    'Use /btw to ask a quick side question without interrupting the current work',
  'status.model.generating': 'Generating...',
  'status.model.thinking': 'Thinking...',
  'status.waitingForConfirmation': 'Waiting for user confirmation...',
  'status.loading.cancelAndTimer': '(esc to cancel, {duration})',
  'status.resume.session': 'Resuming session...',
  'status.resume.withMcp': '{resume} ({status})',
  'status.mcp.connecting':
    'Connecting to MCP servers... ({connected}/{total})',
  'status.mcp.waiting': '{progress} - Waiting for: {servers}{suffix}',
  'status.mcp.more': ', +{count} more',
  'status.retry.slow': "This is taking a bit longer, we're still on it.",
  'status.retry.attempt':
    'Trying to reach {model} (Attempt {attempt}/{maxAttempts})',
  'status.modelSuffix': '{model} Model',
  'status.effortDisabled': 'Disabled Effort',
  'status.contextPrefix': 'ctx',
  'status.shellMode': 'Shell mode enabled',
  'status.shellModeAria': 'Shell mode',
  'status.shellModeDisable': ' (esc to disable)',
  'status.rawMarkdownMode': 'raw markdown mode',
  'status.rawMarkdownToggle': ' ({shortcut} to toggle) ',
  'status.contextUsed': '{percentage}% used',
  'status.toast.exitAgain': '{shortcut} exit again to exit.',
  'status.toast.escapeRewind': '{shortcut} again to rewind.',
  'status.toast.escapeClear': '{shortcut} again to clear prompt.',
  'status.transcript.view': 'Press {shortcut} to view detailed transcript',
  'status.transcript.showing':
    'Showing detailed transcript · {shortcut} to return',
  'status.exitWarning': 'Press {shortcut} again to exit',
  'status.permission.mode.default': 'Default',
  'status.permission.mode.acceptEdits': 'Accept Edits',
  'status.permission.mode.auto': 'Auto Mode',
  'status.permission.mode.autoShort': 'Auto',
  'status.permission.mode.dontAsk': "Don't Ask",
  'status.permission.mode.yolo': 'YOLO',
  'status.permission.cycle': '{shortcut} to {mode}',
  'status.permission.untrusted': 'Trust the project folder to change modes',
  'status.permission.planOn': 'plan on',
  'status.permission.goalOn': 'goal on',
  'status.permission.goalPaused': 'goal paused',
  'status.summary.contextFile.one': '1 {name} file',
  'status.summary.contextFile.many': '{count} {name} files',
  'status.summary.contextFallback.one': '1 context file',
  'status.summary.contextFallback.many': '{count} context files',
  'status.summary.mcp.one': '1 MCP server',
  'status.summary.mcp.many': '{count} MCP servers',
  'status.summary.failed': '{count} Failed',
  'mcp.configuration.failed': 'Failed',
  'mcp.configuration.addressMismatch':
    'MCP server address does not match this environment.',
  'mcp.configuration.addressMismatchDetails':
    'MCP server address {address} does not belong to the current environment.',
  'status.summary.blocked': '{count} Blocked',
  'status.summary.blockedMcp.one': '1 Blocked MCP server',
  'status.summary.blockedMcp.many': '{count} Blocked MCP servers',
  'status.summary.skill.one': '1 skill',
  'status.summary.skill.many': '{count} skills',
  'status.summary.background.one': '1 Background task',
  'status.summary.background.many': '{count} Background tasks',
} as const;
