/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { EXTENSIONS_CONFIG_FILENAME } from './variables.js';
import {
  convertGeminiExtensionPackage,
  isGeminiExtensionConfig,
} from './gemini-converter.js';
import {
  convertClaudePluginPackage,
  convertClaudePluginStandalone,
} from './claude-converter.js';
import {
  convertQoderPlugin,
  QODER_PLUGIN_MANIFEST,
} from './qoder-converter.js';
import type {
  ExtensionNetworkPolicy,
  ExtensionOriginSource,
} from '../config/config.js';
import {
  AGENT_PLUGIN_MANIFEST,
  AGENT_PLUGIN_SCHEMA,
  getAgentPluginSchemaStatus,
} from './agent-plugins-v1/manifest.js';

// 【補足】このファイルの役割: インストール対象のディレクトリがどの形式の拡張/プラグインかを判定し、
// 必要なら Qwen Code ネイティブ形式（qwen-extension.json）へ変換する振り分け役。
// 実際の変換は gemini-converter.ts / claude-converter.ts / qoder-converter.ts が行う。
// 呼び出し元: packages/core/src/extension/extensionManager.ts（インストール/更新処理）、
// packages/core/src/extension/github.ts（GitHub からの取得時）。

// 【補足】拡張として認識するマニフェストファイルの一覧（判定の目印）。
// [0] qwen-extension.json、[3] .claude-plugin/plugin.json のように添字で参照されている箇所があるので順序に意味がある。
// `as const` を付けると要素がリテラル型の readonly タプルになる（Java の不変 List に近いが、型レベルで値まで固定される）。
// github.ts でもリポジトリが拡張かどうかの判定に使われる。
export const SUPPORTED_EXTENSION_MANIFESTS = [
  EXTENSIONS_CONFIG_FILENAME,
  'gemini-extension.json',
  '.claude-plugin/marketplace.json',
  '.claude-plugin/plugin.json',
  QODER_PLUGIN_MANIFEST,
] as const;

// 【補足】形式を判定して変換し、{ 変換後ディレクトリ, 由来（originSource）, 外部コンテンツを含むか } を返す。
// 判定の優先順位（上から順に最初に当てはまったもの）:
//   1. Agent Plugins v1 の plugin.json（pluginName 指定時はこの判定自体をスキップ）
//      - 未対応バージョンのスキーマならエラー、対応版なら変換なしで originSource='AgentPlugins'。
//   2. qwen-extension.json がある → ネイティブ形式なので変換なし（'QwenCode'）。
//   3. gemini-extension.json → Gemini 拡張を変換（'Gemini'）。
//   4. pluginName 指定あり → Claude のマーケットプレイスから該当プラグインを選んで変換（'Claude'）。
//      変換結果にルートの Agent Plugins マニフェストが残っていると後段で agent-plugins-v1 と
//      誤判定されるため削除する【推測】。externalContent はマーケットプレイスのリポジトリ外
//      （github/url/git-subdir 等）のソースを取り込んだかを示す（claude-converter.ts の resolvePluginSource 参照）。
//   5. .qoder-plugin/plugin.json → Qoder プラグインを変換（'Qoder'）。
//   6. .claude-plugin/plugin.json → 単体の Claude プラグインを変換（'Claude'）。
//   どれにも当てはまらなければ元のディレクトリを 'QwenCode' として返す（後続の読み込みで失敗しうる）。
// signal は処理の前後で中断済みかを確認するのに使われる（変換中は convertClaudePluginPackage にも渡す）。
export async function convertCompatibleExtension(
  extensionDir: string,
  pluginName?: string,
  networkPolicy?: ExtensionNetworkPolicy,
  signal?: AbortSignal,
): Promise<{
  extensionDir: string;
  originSource: ExtensionOriginSource;
  externalContent: boolean;
}> {
  signal?.throwIfAborted();
  let newExtensionDir = extensionDir;
  let originSource: ExtensionOriginSource = 'QwenCode';
  let externalContent = false;
  const agentPluginStatus = pluginName
    ? 'unrelated'
    : getAgentPluginSchemaStatus(extensionDir);
  const configFilePath = path.join(
    extensionDir,
    SUPPORTED_EXTENSION_MANIFESTS[0],
  );
  if (agentPluginStatus === 'unsupported') {
    throw new Error(
      `Unsupported Agent Plugins schema. Supported schema: "${AGENT_PLUGIN_SCHEMA}".`,
    );
  } else if (agentPluginStatus === 'supported') {
    originSource = 'AgentPlugins';
  } else if (fs.existsSync(configFilePath)) {
    newExtensionDir = extensionDir;
  } else if (isGeminiExtensionConfig(extensionDir)) {
    newExtensionDir = (await convertGeminiExtensionPackage(extensionDir))
      .convertedDir;
    originSource = 'Gemini';
  } else if (pluginName) {
    // An explicit marketplace selection must win over root-manifest
    // detection: a repo can carry both a marketplace and a root plugin
    // manifest, and silently substituting the latter installs different
    // content than the one selected.
    // マーケットプレイスでの明示的な選択は、ルートのマニフェスト検出より優先しなければならない:
    // 1 つのリポジトリがマーケットプレイスとルートのプラグインマニフェストの両方を持つことがあり、
    // 黙って後者に置き換えると、選択されたものとは異なる内容をインストールしてしまう。
    const converted = await convertClaudePluginPackage(
      extensionDir,
      pluginName,
      networkPolicy,
      signal,
    );
    newExtensionDir = converted.convertedDir;
    if (getAgentPluginSchemaStatus(newExtensionDir) !== 'unrelated') {
      fs.rmSync(path.join(newExtensionDir, AGENT_PLUGIN_MANIFEST), {
        force: true,
      });
    }
    originSource = 'Claude';
    externalContent = converted.externalContent;
  } else if (fs.existsSync(path.join(extensionDir, QODER_PLUGIN_MANIFEST))) {
    newExtensionDir = (await convertQoderPlugin(extensionDir)).convertedDir;
    originSource = 'Qoder';
  } else if (
    fs.existsSync(path.join(extensionDir, SUPPORTED_EXTENSION_MANIFESTS[3]))
  ) {
    newExtensionDir = (await convertClaudePluginStandalone(extensionDir))
      .convertedDir;
    originSource = 'Claude';
  }
  signal?.throwIfAborted();
  return { extensionDir: newExtensionDir, originSource, externalContent };
}
