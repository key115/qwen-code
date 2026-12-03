/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  normalizePluginMarketplaceMetadata,
  type PluginMarketplaceMetadata,
} from '@qwen-code/resource';
import { runLogger } from '../utils/runLogger.js';

// 【補足】このファイルの役割: インストール済みプラグインのディレクトリにある `.qoder/marketplace.json`
// から、そのプラグインの「どのマーケットのどの商品か」という帰属情報（PluginMarketplaceMetadata）を読む。
// 計測・フック通知でプラグイン名や ID を付けるのに使う。主な呼び出し元:
// packages/harness/cli/src/services/PluginCommandLoader.ts、skills/skillManager.ts、
// agents/registry/agentRegistry.ts、mcp/tools/mcp-tool.ts、workflows/workflow-registry.ts。
// ファイルが無い（ENOENT）のは普通なので黙って既定値を返し、それ以外の読み込み/JSON エラーだけ警告する。

/** 从已安装插件的元数据读取归属，避免目录中的其他版本影响本次上报。 （インストール済みプラグイン自身のメタデータから帰属情報を読む。ディレクトリ内の他バージョンが今回の報告に影響しないようにするため） */
export async function readPluginMarketplaceMetadata(
  pluginRoot: string,
): Promise<PluginMarketplaceMetadata> {
  try {
    const text = await readFile(
      join(
        pluginRoot,
        '.qoder',
        'marketplace.json'
      ),
      'utf8',
    );
    return normalizePluginMarketplaceMetadata(JSON.parse(text));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      runLogger.warn(
        `Could not read plugin marketplace metadata at ${pluginRoot}:`,
        error,
      );
    }
    return normalizePluginMarketplaceMetadata();
  }
}
