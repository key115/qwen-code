// 【補足】このファイルの役割: Windows の環境変数 PATH の大文字小文字違いのキー（PATH / Path / path）を
// 1 つの `PATH` に統合する。Windows では環境変数名は大文字小文字を区別しないが、Node.js の process.env を
// スプレッドでコピーした通常オブジェクトは区別するため、子プロセスに `Path` と `PATH` が両方渡ると
// どちらが使われるか不定になり、コマンドが見つからない問題が起こり得る。
// 呼び出し元: packages/core/src/services/shellExecutionService.ts（シェル実行時の環境変数）、
// packages/core/src/tools/tool-registry.ts（ツール探索コマンドの実行環境）、tools/mcp-client.ts（stdio MCP サーバーの起動環境）、
// tools/autofix-pr.ts。packages/node-repl/src/win-path.ts には同等の独立コピーがある。
// 【補足】このファイルにはライセンスヘッダーが無い（元のソースのまま）。

const WINDOWS_PATH_DELIMITER = ';';
// 【補足】直前に統合した入力の指紋と結果のキャッシュ（同じ環境で何度も呼ばれるため）。
let cachedWindowsPathFingerprint: string | undefined;
let cachedMergedWindowsPath: string | undefined;

/**
 * Merges multiple PATH-like environment variable values into a single
 * deduplicated string, preserving the original order and removing duplicates.
 *
 * @param env - The environment object containing PATH-like keys
 * @param pathKeys - Ordered list of keys whose values should be merged
 * @returns The merged PATH string, or undefined if no entries were found
 *
 * 日本語
 * PATH 系の複数の環境変数の値を、重複を除いた 1 つの文字列に統合する。元の順序を保ち、重複は除去する。
 * env: PATH 系のキーを含む環境変数オブジェクト
 * pathKeys: 値を統合するキーの順序付きリスト
 * 戻り値: 統合した PATH 文字列。エントリが 1 つも無ければ undefined。
 * 【補足】重複判定は文字列の完全一致（大文字小文字や末尾の `\` の違いは別物として扱う）。
 */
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

/**
 * Returns a fingerprint string for the given PATH-like keys, used for caching.
 *
 * 日本語
 * 指定した PATH 系キーの指紋（fingerprint）文字列を返す。キャッシュ判定に使う。
 * 【補足】`キー=値` を NUL 文字（\0）区切りで連結したもの。NUL は環境変数に含まれないので区切りとして安全。
 */
function getWindowsPathFingerprint(
  env: NodeJS.ProcessEnv,
  pathKeys: string[],
): string {
  return pathKeys.map((key) => `${key}=${env[key] ?? ''}`).join('\0');
}

/**
 * Sorts PATH-like keys so that uppercase `PATH` comes first, followed by
 * other casing variants in lexicographic order.
 *
 * 日本語
 * PATH 系のキーを、大文字の `PATH` が先頭、その後に他の大文字小文字の変種が辞書順で並ぶよう並べ替える。
 * 【補足】`[...pathKeys]` でコピーしてから sort する（sort は配列を破壊的に変更するため、引数を書き換えない）。
 */
function sortPathKeys(pathKeys: string[]): string[] {
  return [...pathKeys].sort((left, right) => {
    if (left === 'PATH') {
      return -1;
    }
    if (right === 'PATH') {
      return 1;
    }
    return left.localeCompare(right);
  });
}

/**
 * Normalizes PATH-like environment variables on Windows by merging all
 * case-variant keys (PATH, Path, path, etc.) into a single canonical `PATH`
 * key with deduplicated entries. On non-Windows platforms this is a no-op.
 *
 * Results are cached by fingerprint to avoid redundant merges when the
 * environment has not changed between calls.
 *
 * @param env - The environment object to normalize
 * @returns A new environment object with a single canonical `PATH` key
 *
 * 日本語
 * Windows で PATH 系の環境変数を正規化する。大文字小文字違いのキー（PATH、Path、path など）をすべて
 * 重複を除いたエントリを持つ 1 つの正規の `PATH` キーに統合する。Windows 以外のプラットフォームでは何もしない。
 *
 * 環境が呼び出し間で変わっていない場合に無駄な統合を避けるため、結果を指紋でキャッシュする。
 *
 * env: 正規化する環境変数オブジェクト
 * 戻り値: 正規の `PATH` キーを 1 つだけ持つ新しい環境変数オブジェクト
 * 【補足】Windows 以外では引数 env をそのまま（コピーせず）返す点に注意。
 */
export function normalizePathEnvForWindows(
  env: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  if (process.platform !== 'win32') {
    return env;
  }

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
