/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { findProjectRoot } from './memoryDiscovery.js';
import { normalizePath } from './paths.js';
import type { AgentsMdSizePolicy } from '../config-service/features/agentsMdSizePolicy.js';

// 【補足】このファイルの役割: プロジェクトの AGENTS.md（LLM へのプロジェクト固有指示ファイル）の合計サイズを測り、
// 設定された上限（AgentsMdSizePolicy.projectDocMaxBytes）に達していれば警告文を作る。
// 指示ファイルが大きすぎるとシステムプロンプトが肥大化し、コンテキストウィンドウ（context window）を圧迫するため。
// 計測するだけで、ファイルの読み込みや内容の切り詰めには一切影響しない。
// 呼び出し元: context/memoryContextManager.ts（measureAgentsMdSize / evaluateAgentsMdSize）、
// cli/src/ui/hooks/useAgentsMdSizeWarning.ts（formatAgentsMdSizeWarning で警告を UI に表示）。

// 【補足】計測対象 1 ファイル分の情報。depth はプロジェクトルートからの階層の深さ（ルート = 0）。
export interface AgentsMdSizeFile {
  path: string;
  bytes: number;
  depth: number;
}

// 【補足】計測結果。loadStatus の意味:
// - complete: 1 つ以上のファイルを問題なく計測できた / absent: 対象ファイルが無い（または中身が空）
// - partial: 一部のファイルで読み取りエラーがあった / blocked: allowed=false（信頼されていない等）で計測しなかった
// `'a' | 'b'` は文字列リテラル型のユニオン（Java の enum に近い使い方）。
export interface AgentsMdSizeMeasurement {
  files: AgentsMdSizeFile[];
  totalBytes: number;
  measuredAt: number;
  loadStatus: 'complete' | 'absent' | 'partial' | 'blocked';
  readErrorCount: number;
}

// 【補足】計測結果に、しきい値と判定結果、計測のきっかけ（reason）を加えたスナップショット。
// `extends` でインターフェースのプロパティを引き継ぐ（Java の interface 継承と同じ）。
export interface AgentsMdSizeSnapshot extends AgentsMdSizeMeasurement {
  thresholdBytes: number;
  thresholdSource: AgentsMdSizePolicy['source'];
  thresholdReached: boolean;
  reason: 'startup' | 'refresh' | 'qcs_update';
}

/** Raw project root -> cwd instruction chain only; one selected file per directory.
 * User/local/rules/imports/JIT/extra workspace roots never consume this budget.
 * Measurement does not change the instruction loader or truncate any content.
 *
 * 日本語
 * 対象は「生の（raw）プロジェクトルート → cwd」の指示ファイルの連鎖だけで、各ディレクトリから 1 ファイルを選ぶ。
 * ユーザー/ローカル設定、rules、インポート、JIT（必要時に読み込まれる）指示、追加のワークスペースルートは
 * この予算（budget）を消費しない。
 * 計測は指示ローダーの挙動を変えず、内容を切り詰めることもない。
 * 【補足】処理手順:
 * 1. cwd から上に辿ってプロジェクトルート（boundaryMarkers で判定。例: .git）までのディレクトリ列を作る（ルートが先頭）。
 * 2. 候補ファイル名を AGENTS.override.md → AGENTS.md → fallbackFilenames の優先順で並べ、パス区切りを含む不正名を除外する。
 * 3. 各ディレクトリで最初に見つかったファイル 1 つだけを計測し、そのバイト数を合計する。
 */
export async function measureAgentsMdSize(options: {
  cwd: string;
  boundaryMarkers: readonly string[];
  fallbackFilenames: readonly string[];
  allowed: boolean;
  isExcluded?: (file: string) => boolean;
}): Promise<AgentsMdSizeMeasurement> {
  const measurement: AgentsMdSizeMeasurement = {
    files: [],
    totalBytes: 0,
    measuredAt: Date.now(),
    loadStatus: options.allowed ? 'absent' : 'blocked',
    readErrorCount: 0,
  };
  if (!options.allowed) return measurement;
  const cwd = path.resolve(options.cwd);
  const root = (await findProjectRoot(cwd, options.boundaryMarkers)) ?? cwd;
  // 【補足】cwd から親へ辿り、先頭に追加（unshift）していくので、directories は [root, ..., cwd] の順になる。
  // ファイルシステムのルートに到達したら（dirname が自分自身を返す）打ち切る。
  const directories = [cwd];
  while (normalizePath(directories[0]) !== normalizePath(root)) {
    const parent = path.dirname(directories[0]);
    if (parent === directories[0]) break;
    directories.unshift(parent);
  }
  // 【補足】`[...new Set([...])]` は重複除去のイディオム。filter で ".", ".." やディレクトリ区切りを含む名前を弾き、
  // ディレクトリ外のファイルを指せないようにしている。
  const filenames = [
    ...new Set([
      'AGENTS.override.md',
      'AGENTS.md',
      ...options.fallbackFilenames,
    ]),
  ].filter(
    (name) =>
      name.length > 0 &&
      name !== '.' &&
      name !== '..' &&
      path.basename(name) === name,
  );
  for (const [depth, directory] of directories.entries()) {
    for (const filename of filenames) {
      const file = path.join(directory, filename);
      if (options.isExcluded?.(file)) continue;
      // 【補足】存在しない（ENOENT）のは正常（次の候補へ）。それ以外の stat エラーは読み取りエラーとして数える。
      try {
        if (!(await fs.stat(file)).isFile()) continue;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
          measurement.readErrorCount++;
        continue;
      }
      try {
        const content = await fs.readFile(file);
        // 【補足】fatal: true の TextDecoder は不正な UTF-8 で例外を投げる → 読み取りエラー扱いになる。
        // 空白だけのファイルは計測対象に含めない。
        const text = new TextDecoder('utf-8', { fatal: true }).decode(content);
        if (text.trim().length > 0) {
          measurement.files.push({
            path: file,
            bytes: content.byteLength,
            depth,
          });
          measurement.totalBytes += content.byteLength;
        }
      } catch {
        measurement.readErrorCount++;
      }
      // A selected empty/unreadable file does not cause fallback selection.
      // （日本語）選ばれたファイルが空・読めない場合でも、次の候補ファイルへのフォールバックは行わない。
      // 【補足】実際の指示ローダーも同じく 1 ディレクトリ 1 ファイルを選ぶので、それと計測結果を一致させるため【推測】。
      break;
    }
  }
  // 【補足】ネストした三項演算子: 読み取りエラーがあれば partial、ファイルがあれば complete、無ければ absent。
  measurement.loadStatus =
    measurement.readErrorCount > 0
      ? 'partial'
      : measurement.files.length > 0
        ? 'complete'
        : 'absent';
  return measurement;
}

// 【補足】計測結果をポリシー（上限バイト数とその設定元）と照合し、しきい値到達かどうかを判定する。
// blocked（計測していない）の場合は常に未到達扱い。
export function evaluateAgentsMdSize(
  measurement: AgentsMdSizeMeasurement,
  policy: AgentsMdSizePolicy,
  reason: AgentsMdSizeSnapshot['reason'],
): AgentsMdSizeSnapshot {
  return {
    ...measurement,
    thresholdBytes: policy.projectDocMaxBytes,
    thresholdSource: policy.source,
    thresholdReached:
      measurement.loadStatus !== 'blocked' &&
      measurement.totalBytes >= policy.projectDocMaxBytes,
    reason,
  };
}

// 【補足】UI に出す警告メッセージを組み立てる。合計バイト数・上限と、各ファイルのパスとサイズを列挙する。
export function formatAgentsMdSizeWarning(
  snapshot: AgentsMdSizeSnapshot,
): string {
  return (
    `Project AGENTS.md instruction chain reached the size budget (${snapshot.totalBytes.toLocaleString()} bytes >= ${snapshot.thresholdBytes.toLocaleString()} bytes). Large instructions may impact performance. This warning does not truncate content; consider shortening these files:\n` +
    snapshot.files
      .map((file) => `  ${file.path} (${file.bytes.toLocaleString()} bytes)`)
      .join('\n')
  );
}
