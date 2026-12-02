/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 自動メモリ（managed auto-memory）のトピックファイル本文を
// エントリ単位（要約 summary / 理由 why / 適用方法 howToApply）にパース・再レンダリングする純粋関数群。
// 新形式（1 ファイル 1 エントリのプレーンテキスト）と旧形式（箇条書きで複数エントリを持つトピックファイル）の両方を読める。
// 主な利用者: packages/core/src/memory/forget.ts（エントリ単位でメモリを忘れる際の検索・書き戻し）。

// 【補足】1 件のメモリ。`?` 付きプロパティは省略可能（undefined になり得る）を表す。
export interface ManagedAutoMemoryEntry {
  summary: string;
  why?: string;
  howToApply?: string;
}

// 【補足】改行・タブを含む連続空白を 1 つの半角スペースにまとめ、前後の空白を取り除く。
function normalizeText(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/**
 * Returns the `# Heading` line from a body, or a default.
 * Used when reading old-format multi-entry topic files.
 *
 * 日本語
 * 本文から `# 見出し` の行を返します。無ければ既定値（`# Memory`）を返します。
 * 旧形式の複数エントリを持つトピックファイルを読むときに使います。
 */
export function getAutoMemoryBodyHeading(body: string): string {
  return (
    body
      .split('\n')
      .map((line) => line.trim())
      .find((line) => line.startsWith('# ')) ?? '# Memory'
  );
}

/**
 * Parses memory entries from a body string.
 *
 * Supports two formats:
 *
 * **New (per-entry file) format** — the body starts with the plain-text summary,
 * followed by optional top-level `Why:` / `How to apply:` lines:
 * ```
 * Use short responses when debugging
 *
 * Why: The user prefers brevity in debug sessions.
 * How to apply: Keep replies to 3 sentences max.
 * ```
 *
 * **Legacy (multi-entry topic file) format** — each entry begins with a `- bullet`
 * prefix; nested fields use 2-space indent:
 * ```
 * # Feedback Memory
 *
 * - Use short responses when debugging
 *   - Why: The user prefers brevity in debug sessions.
 * - Always use TypeScript strict mode
 *   - Why: Catches bugs early.
 * ```
 *
 * 日本語
 * 本文の文字列からメモリエントリをパースします。
 *
 * 2 つの形式に対応します:
 *
 * **新形式（1 エントリ 1 ファイル）** — 本文はプレーンテキストの要約で始まり、その後に任意で
 * トップレベルの `Why:` / `How to apply:` 行が続きます（上の 1 つ目の例）。
 *
 * **旧形式（複数エントリのトピックファイル）** — 各エントリは `- 箇条書き` の接頭辞で始まり、
 * 入れ子のフィールドは 2 スペースでインデントします（上の 2 つ目の例）。
 *
 * 【補足】1 行ずつ次の順に判定する状態機械（current が「現在組み立て中のエントリ」）:
 * 1. 空行・`_No entries yet._`・`# 見出し` は読み飛ばす
 * 2. インデントされた Why/How to apply → current に設定（旧形式）
 * 3. トップレベルの Why/How to apply（`**太字**` 可）→ current に設定（新形式）。current が無ければ捨てる
 * 4. `- ` / `* ` で始まる行 → 直前のエントリを確定し、新しいエントリを開始（旧形式）
 * 5. それ以外のプレーンテキスト → 直前のエントリを確定し、新しいエントリを開始（新形式）
 */
export function parseAutoMemoryEntries(body: string): ManagedAutoMemoryEntry[] {
  const entries: ManagedAutoMemoryEntry[] = [];
  let current: ManagedAutoMemoryEntry | null = null;

  for (const rawLine of body.split('\n')) {
    const trimmed = rawLine.trim();
    if (
      !trimmed ||
      trimmed === '_No entries yet._' ||
      trimmed.startsWith('# ')
    ) {
      continue;
    }

    // Indented nested field — legacy format: `  - Why: ...` or `  Why: ...`
    // インデントされた入れ子のフィールド（旧形式）: `  - Why: ...` または `  Why: ...`
    if (current) {
      const indentedMatch = rawLine.match(
        /^[\t ]{2,}(?:[-*][\t ]+)?(Why|How to apply|How_to_apply):[\t ]*(\S.*)$/i,
      );
      if (indentedMatch) {
        const [, rawKey, rawValue] = indentedMatch;
        const value = normalizeText(rawValue);
        if (value) {
          switch (rawKey.toLowerCase()) {
            case 'why':
              current.why = value;
              break;
            case 'how to apply':
            case 'how_to_apply':
              current.howToApply = value;
              break;
            default:
              break;
          }
        }
        continue;
      }
    }

    // Top-level named field — new format: `Why: ...` or `**How to apply**: ...`
    // トップレベルの名前付きフィールド（新形式）: `Why: ...` または `**How to apply**: ...`
    const topLevelMatch = trimmed.match(
      /^(?:\*\*)?(Why|How to apply|How_to_apply)(?:\*\*)?:[ \t]*(\S.*)$/i,
    );
    if (topLevelMatch) {
      const [, rawKey, rawValue] = topLevelMatch;
      const value = normalizeText(rawValue);
      if (value && current) {
        switch (rawKey.toLowerCase()) {
          case 'why':
            current.why = value;
            break;
          case 'how to apply':
          case 'how_to_apply':
            current.howToApply = value;
            break;
          default:
            break;
        }
      }
      continue;
    }

    // Bullet prefix — legacy format: `- Summary text`
    // 箇条書きの接頭辞（旧形式）: `- 要約テキスト`
    if (/^[-*]\s+/.test(trimmed)) {
      if (current) {
        entries.push(current);
      }
      current = {
        summary: normalizeText(trimmed.replace(/^[-*]\s+/, '')),
      };
      continue;
    }

    // Plain text — new per-entry format: each plain-text line starts a new
    // entry. If a current entry is already open, close it first so that
    // multi-entry bodies produced by renderAutoMemoryBody can round-trip
    // correctly through parse→rewrite without losing later entries.
    //
    // 日本語
    // プレーンテキスト（新しい 1 エントリ形式）: プレーンテキストの各行が新しいエントリを開始します。
    // すでに開いているエントリがあれば先に閉じます。これにより、renderAutoMemoryBody が出力した
    // 複数エントリの本文も、パース→書き直しの往復（round-trip）で後続のエントリを失わずに扱えます。
    if (current) {
      entries.push(current);
    }
    current = { summary: normalizeText(trimmed) };
  }

  if (current) {
    entries.push(current);
  }

  return entries;
}

// 【補足】エントリ配列を新形式の本文テキストに戻す（parseAutoMemoryEntries の逆変換）。
// エントリ間・フィールド間は空行で区切り、空配列なら `_No entries yet._` を返す。
// 第 1 引数の見出しは使われない（`_` 接頭辞は「未使用の引数」を示す慣習で、lint の未使用警告を避ける）。
export function renderAutoMemoryBody(
  _heading: string,
  entries: ManagedAutoMemoryEntry[],
): string {
  if (entries.length === 0) {
    return '_No entries yet._';
  }

  const lines: string[] = [];
  for (let i = 0; i < entries.length; i++) {
    if (i > 0) {
      lines.push('');
    }
    const entry = entries[i];
    lines.push(normalizeText(entry.summary));
    if (entry.why) {
      lines.push('', `Why: ${normalizeText(entry.why)}`);
    }
    if (entry.howToApply) {
      lines.push('', `How to apply: ${normalizeText(entry.howToApply)}`);
    }
  }

  return lines.join('\n');
}

// 【補足】同じエントリの既存版（current）と新規版（incoming）を統合する。要約は新しい方を優先し、
// why/howToApply は既存の値を優先して、無い場合だけ新しい値で補う（`??` は null/undefined のときだけ右辺を使う）。
export function mergeAutoMemoryEntry(
  current: ManagedAutoMemoryEntry,
  incoming: ManagedAutoMemoryEntry,
): ManagedAutoMemoryEntry {
  return {
    summary: incoming.summary || current.summary,
    why: current.why ?? incoming.why,
    howToApply: current.howToApply ?? incoming.howToApply,
  };
}

// 【補足】要約・理由・適用方法を空白でつないで小文字化した検索用文字列を作る。
// forget.ts で、忘れる対象を部分一致検索するときに使われる。
// `(value): value is string => ...` は型ガード付きの filter で、結果の配列型から undefined を除外できる。
export function buildAutoMemoryEntrySearchText(
  entry: ManagedAutoMemoryEntry,
): string {
  return [entry.summary, entry.why, entry.howToApply]
    .filter((value): value is string => Boolean(value))
    .join(' ')
    .toLowerCase();
}
