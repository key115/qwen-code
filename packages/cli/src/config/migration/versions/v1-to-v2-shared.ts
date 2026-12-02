/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Structural mapping table for V1 -> V2.
 *
 * Used by:
 * - v1->v2 migration execution
 * - warnings for residual legacy keys in latest-version settings files
 *
 * 日本語
 * V1 から V2 への構造の対応表。
 * - v1->v2 の移行を実行するときに使う。
 * - 最新版の設定ファイルに旧形式のキーが残っている場合の警告にも使う。
 */
export const V1_TO_V2_MIGRATION_MAP: Record<string, string> = {
  accessibility: 'ui.accessibility',
  allowedTools: 'tools.allowed',
  allowMCPServers: 'mcp.allowed',
  autoAccept: 'tools.autoAccept',
  autoConfigureMaxOldSpaceSize: 'advanced.autoConfigureMemory',
  bugCommand: 'advanced.bugCommand',
  chatCompression: 'model.chatCompression',
  checkpointing: 'general.checkpointing',
  coreTools: 'tools.core',
  contextFileName: 'context.fileName',
  customThemes: 'ui.customThemes',
  customWittyPhrases: 'ui.customWittyPhrases',
  debugKeystrokeLogging: 'general.debugKeystrokeLogging',
  dnsResolutionOrder: 'advanced.dnsResolutionOrder',
  enforcedAuthType: 'security.auth.enforcedType',
  excludeTools: 'tools.exclude',
  excludeMCPServers: 'mcp.excluded',
  excludedProjectEnvVars: 'advanced.excludedEnvVars',
  extensions: 'extensions',
  fileFiltering: 'context.fileFiltering',
  folderTrustFeature: 'security.folderTrust.featureEnabled',
  folderTrust: 'security.folderTrust.enabled',
  hasSeenIdeIntegrationNudge: 'ide.hasSeenNudge',
  hideWindowTitle: 'ui.hideWindowTitle',
  showStatusInTitle: 'ui.showStatusInTitle',
  hideTips: 'ui.hideTips',
  showLineNumbers: 'ui.showLineNumbers',
  showCitations: 'ui.showCitations',
  ideMode: 'ide.enabled',
  includeDirectories: 'context.includeDirectories',
  loadMemoryFromIncludeDirectories: 'context.loadFromIncludeDirectories',
  maxSessionTurns: 'model.maxSessionTurns',
  mcpServers: 'mcpServers',
  mcpServerCommand: 'mcp.serverCommand',
  memoryImportFormat: 'context.importFormat',
  model: 'model.name',
  preferredEditor: 'general.preferredEditor',
  sandbox: 'tools.sandbox',
  selectedAuthType: 'security.auth.selectedType',
  shouldUseNodePtyShell: 'tools.shell.enableInteractiveShell',
  shellPager: 'tools.shell.pager',
  shellShowColor: 'tools.shell.showColor',
  skipNextSpeakerCheck: 'model.skipNextSpeakerCheck',
  telemetry: 'telemetry',
  theme: 'ui.theme',
  toolDiscoveryCommand: 'tools.discoveryCommand',
  toolCallCommand: 'tools.callCommand',
  usageStatisticsEnabled: 'privacy.usageStatisticsEnabled',
  useExternalAuth: 'security.auth.useExternal',
  useRipgrep: 'tools.useRipgrep',
  vimMode: 'general.vimMode',
  enableWelcomeBack: 'ui.enableWelcomeBack',
  approvalMode: 'tools.approvalMode',
  sessionTokenLimit: 'model.sessionTokenLimit',
  contentGenerator: 'model.generationConfig',
  skipLoopDetection: 'model.skipLoopDetection',
  skipStartupContext: 'model.skipStartupContext',
  enableOpenAILogging: 'model.enableOpenAILogging',
  tavilyApiKey: 'advanced.tavilyApiKey',
};

/**
 * Top-level keys that are V2/V3 containers.
 * If one of these keys already has object value, treat it as latest-format data.
 *
 * 日本語
 * V2 と V3 のトップレベルにあるコンテナーのキー。
 * これらのキーの値がすでにオブジェクトなら、新形式のデータとして扱う。
 */
export const V2_CONTAINER_KEYS = new Set([
  'ui',
  'tools',
  'mcp',
  'advanced',
  'model',
  'general',
  'context',
  'security',
  'ide',
  'privacy',
  'telemetry',
  'extensions',
]);

/**
 * Legacy disable* keys that remain in disable* form for V2.
 *
 * 日本語
 * V2 でも disable* の形式のまま残る旧キー。
 */
export const V1_TO_V2_PRESERVE_DISABLE_MAP: Record<string, string> = {
  disableAutoUpdate: 'general.disableAutoUpdate',
  disableUpdateNag: 'general.disableUpdateNag',
  disableLoadingPhrases: 'ui.accessibility.disableLoadingPhrases',
  disableFuzzySearch: 'context.fileFiltering.disableFuzzySearch',
  disableCacheControl: 'model.generationConfig.disableCacheControl',
};

export const CONSOLIDATED_DISABLE_KEYS = new Set([
  'disableAutoUpdate',
  'disableUpdateNag',
]);

/**
 * Keys that indicate V1-like top-level structure when holding primitive values.
 *
 * 日本語
 * プリミティブ値を持つとき、V1 のようなトップレベル構造を示すキー。
 */
export const V1_INDICATOR_KEYS = [
  // From V1_TO_V2_MIGRATION_MAP - keys that map to different paths in V2
  //
  // 日本語
  // V1_TO_V2_MIGRATION_MAP から取得した、V2 では別のパスに移るキー。
  'theme',
  'model',
  'autoAccept',
  'hideTips',
  'vimMode',
  'checkpointing',
  'accessibility',
  'allowedTools',
  'allowMCPServers',
  'autoConfigureMaxOldSpaceSize',
  'bugCommand',
  'chatCompression',
  'coreTools',
  'contextFileName',
  'customThemes',
  'customWittyPhrases',
  'debugKeystrokeLogging',
  'dnsResolutionOrder',
  'enforcedAuthType',
  'excludeTools',
  'excludeMCPServers',
  'excludedProjectEnvVars',
  'fileFiltering',
  'folderTrustFeature',
  'folderTrust',
  'hasSeenIdeIntegrationNudge',
  'hideWindowTitle',
  'showStatusInTitle',
  'showLineNumbers',
  'showCitations',
  'ideMode',
  'includeDirectories',
  'loadMemoryFromIncludeDirectories',
  'maxSessionTurns',
  'mcpServerCommand',
  'memoryImportFormat',
  'preferredEditor',
  'sandbox',
  'selectedAuthType',
  'shouldUseNodePtyShell',
  'shellPager',
  'shellShowColor',
  'skipNextSpeakerCheck',
  'toolDiscoveryCommand',
  'toolCallCommand',
  'usageStatisticsEnabled',
  'useExternalAuth',
  'useRipgrep',
  'enableWelcomeBack',
  'approvalMode',
  'sessionTokenLimit',
  'contentGenerator',
  'skipLoopDetection',
  'skipStartupContext',
  'enableOpenAILogging',
  'tavilyApiKey',
  // From V1_TO_V2_PRESERVE_DISABLE_MAP - disable* keys that get nested in V2
  //
  // 日本語
  // V1_TO_V2_PRESERVE_DISABLE_MAP から取得した、V2 では入れ子になる disable* キー。
  'disableAutoUpdate',
  'disableUpdateNag',
  'disableLoadingPhrases',
  'disableFuzzySearch',
  'disableCacheControl',
];
