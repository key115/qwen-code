/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { statSync } from 'node:fs';
import { threadId } from 'node:worker_threads';
import type { SyncAtomicWriteDiagnostic } from '../../utils/fileWriteUtils.js';
import { runLogger } from '../../utils/runLogger.js';

// 【補足】このファイルの役割: インストール状態ファイル installed_plugins_v2.json の読み書きに関する
// 診断ログ（どのプロセス/ワーカースレッドが、なぜ書いたか・なぜ読めなかったか）を runLogger に出す。
// 複数プロセスが同じ状態ファイルを同時に更新したときの競合や破損を後から調査するためのもの。
// 呼び出し元は installedPluginsManager.ts など、状態ファイルを読み書きする管理コード【推測】。

// 【補足】アトミック書き込み（一時ファイルに書いてからリネーム）の各段階で呼ばれるコールバックを返す。
// reason は「なぜ書き込むのか」（例: install / uninstall）を示すラベル。fallback・failed のときだけ warn、
// それ以外は通常ログ。戻り値は高階関数（関数を返す関数）で、書き込みユーティリティに渡して使う。
/** 仅关联本地 PID 与 Worker，不引入跨端协议或记录插件身份。 （ローカルの PID とワーカースレッドだけを関連付ける。端末間のプロトコルを持ち込んだり、プラグインの識別情報を記録したりはしない） */
export function pluginStateWriteDiagnostics(
  reason: string,
): (event: SyncAtomicWriteDiagnostic) => void {
  return (event) => {
    const detail = {
      file: 'installed_plugins_v2.json',
      reason,
      pid: process.pid,
      threadId,
      ...event,
    };
    if (event.event === 'fallback' || event.event === 'failed') {
      runLogger.warn('[InstalledPlugins] State write', detail);
    } else {
      runLogger.log('[InstalledPlugins] State write', detail);
    }
  };
}

// 【補足】サイズ（byteLength）と更新時刻（mtimeMs）を記録しておくと、「空ファイルだった」「別プロセスが
// 書き換え中だった」などの原因を切り分けやすい。
/** 只在读取异常时补充文件元数据，不额外扫描正常读取路径。 （読み込みに失敗したときだけファイルのメタデータを補足する。正常な読み込み経路では余計な stat を行わない） */
export function logPluginStateReadFailure(
  filePath: string,
  raw: string | undefined,
  errorCode: string,
): void {
  try {
    let byteLength: number | undefined =
      raw === undefined ? undefined : Buffer.byteLength(raw, 'utf8');
    let mtimeMs: number | undefined;
    try {
      const metadata = statSync(filePath);
      byteLength = metadata.size;
      mtimeMs = metadata.mtimeMs;
    } catch {
      // 文件可能已被其它写入者替换或删除，保留本次读取的长度。
      // （ファイルが他の書き込み元によって置き換え・削除されている可能性がある。その場合は今回読んだ内容の長さを残す）
    }
    runLogger.warn('[InstalledPlugins] State read failed', {
      file: 'installed_plugins_v2.json',
      pid: process.pid,
      threadId,
      errorCode,
      byteLength,
      mtimeMs,
      readByteLength:
        raw === undefined ? undefined : Buffer.byteLength(raw, 'utf8'),
      empty: raw === undefined ? undefined : raw.length === 0,
    });
  } catch {
    // 诊断不得改变读取降级语义。
    // （診断処理が例外を投げて、読み込み失敗時のフォールバック動作を変えてはならない）
  }
}
