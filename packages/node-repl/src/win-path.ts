/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Standalone copy of qwen-code core's `normalizePathEnvForWindows`.
 *
 * On Windows, environment variables are case-insensitive but Node exposes every
 * casing variant (PATH, Path, path). When we spawn the kernel child we merge all
 * case-variant PATH keys into a single canonical `PATH` with deduplicated
 * entries. On non-Windows platforms this is a no-op.
 *
 * 日本語
 * qwen-code core の `normalizePathEnvForWindows` を単体でコピーしたもの。
 *
 * Windows では環境変数名の大文字小文字が区別されないが、Node はすべての表記揺れ
 * （PATH, Path, path）をそのまま公開する。カーネルの子プロセスを起動する際、
 * 大文字小文字違いの PATH キーをすべて統合し、重複を除いた 1 つの正規の `PATH` にまとめる。
 * Windows 以外のプラットフォームでは何もしない。
 * 【補足】呼び出し元: packages/node-repl/src/kernel-manager.ts の createKernelEnv()。
 * 子プロセスに PATH と Path が両方渡ると、どちらが使われるか不定になり、コマンド解決が壊れうるため。
 * 【補足】下の 2 つの cached* 変数は、入力が前回と同じなら統合結果を再利用するためのモジュール単位キャッシュ。
 */
const WINDOWS_PATH_DELIMITER = ';';
let cachedWindowsPathFingerprint: string | undefined;
let cachedMergedWindowsPath: string | undefined;

// 【補足】pathKeys の順で各 PATH 値を ';' で分割し、初出順を保ったまま重複エントリを除いて連結する。
// 1 つもエントリがなければ undefined を返す。
export function mergeWindowsPathValues(
  env: NodeJS.ProcessEnv,
  pathKeys: string[],
): string | undefined {
  const mergedEntries: string[] = [];
  const seenEntries = new Set<string>();

  for (const key of pathKeys) {
    const value = env[key];
    if (value === undefined) {
      continue;
    }

    for (const entry of value.split(WINDOWS_PATH_DELIMITER)) {
      if (seenEntries.has(entry)) {
        continue;
      }
      seenEntries.add(entry);
      mergedEntries.push(entry);
    }
  }

  return mergedEntries.length > 0
    ? mergedEntries.join(WINDOWS_PATH_DELIMITER)
    : undefined;
}

// 【補足】キャッシュ判定用の指紋（fingerprint）。キー名と値を NUL 文字（\0）区切りで連結した文字列。
function getWindowsPathFingerprint(
  env: NodeJS.ProcessEnv,
  pathKeys: string[],
): string {
  return pathKeys.map((key) => `${key}=${env[key] ?? ''}`).join('\0');
}

// 【補足】'PATH'（大文字）を必ず先頭にし、残りは文字列順に並べる。
// 統合時に正規の PATH のエントリが優先（先に出現）されるようにするため。
function sortPathKeys(pathKeys: string[]): string[] {
  return [...pathKeys].sort((left, right) => {
    if (left === 'PATH') {
      return -1;
    }
    if (right === 'PATH') {
      return 1;
    }
    return left < right ? -1 : left > right ? 1 : 0;
  });
}

export function normalizePathEnvForWindows(
  env: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  if (process.platform !== 'win32') {
    return env;
  }

  // 【補足】スプレッド構文 { ...env } で浅いコピーを作り、呼び出し元の env を変更しないようにする。
  const normalized: NodeJS.ProcessEnv = { ...env };
  const pathKeys = Object.keys(normalized).filter(
    (key) => key.toLowerCase() === 'path',
  );

  if (pathKeys.length === 0) {
    return normalized;
  }

  const orderedPathKeys = sortPathKeys(pathKeys);

  const fingerprint = getWindowsPathFingerprint(normalized, orderedPathKeys);
  const canonicalValue =
    fingerprint === cachedWindowsPathFingerprint
      ? cachedMergedWindowsPath
      : mergeWindowsPathValues(normalized, orderedPathKeys);

  if (fingerprint !== cachedWindowsPathFingerprint) {
    cachedWindowsPathFingerprint = fingerprint;
    cachedMergedWindowsPath = canonicalValue;
  }

  // 【補足】表記揺れのキー（Path, path など）を削除し、統合値を 'PATH' だけに設定する。
  for (const key of pathKeys) {
    if (key !== 'PATH') {
      delete normalized[key];
    }
  }

  if (canonicalValue !== undefined) {
    normalized['PATH'] = canonicalValue;
  }

  return normalized;
}
