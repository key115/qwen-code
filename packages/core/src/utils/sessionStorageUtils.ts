/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Portable session storage utilities for efficient session metadata reading.
 *
 * Provides string-level JSON field extraction (no full parse) and head/tail
 * file reading for fast session metadata access on large JSONL files.
 *
 * 日本語
 * セッションのメタデータを効率よく読むための、移植性のあるセッションストレージ用ユーティリティ。
 *
 * 文字列レベルでの JSON フィールド抽出（全体をパースしない）と、ファイルの先頭/末尾だけを読む処理を
 * 提供し、大きな JSONL ファイルでもセッションのメタデータに高速にアクセスできるようにする。
 */

// 【補足】このファイルの役割: 会話記録（セッションのトランスクリプト）は 1 行 1 JSON レコードの JSONL
// ファイルとして追記保存され、数十 MB に達することがある。セッション一覧（/resume のピッカー等）で
// 全ファイルを JSON.parse していては遅すぎるため、次の工夫でタイトル等のメタデータだけを高速に読む:
// - ファイル末尾（と必要なら先頭）の 64KB だけを読む（LITE_READ_BUF_SIZE）
// - 行全体をパースせず、`"key":"value"` を文字列走査で抜き出す（途中で切れた行にも強い）
// - 「マネージドセッション」形式（ジャーナル＋スナップショット）のヘッダー/ドメインレコードの判定・読み取り
// 主な呼び出し元: packages/core/src/services/sessionService.ts（セッション一覧・タイトル取得）、
// packages/core/src/services/chatRecordingService.ts（記録）、
// packages/core/src/services/session-transcript-reader.ts、packages/core/src/managed-runtime/** など。

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import * as path from 'node:path';
import { getProjectHash } from './paths.js';
import {
  _recoverObjectsFromLine,
  parseLineTolerantWithIntegrity,
} from './jsonl-utils.js';
import { openSyncNoFollow } from './no-follow-open.js';
import {
  readLocalJournalBytes,
  readLocalJournalFirstLine,
  readLocalJournalHeader,
  readLocalSnapshotDomainBody,
} from './local-managed-journal-snapshot.js';
import { ManagedSessionRecordError } from './managed-session-format.js';

/** Size of the head/tail buffer for lite metadata reads (64KB). （軽量メタデータ読み取りで使う先頭/末尾バッファのサイズ＝64KB。） */
export const LITE_READ_BUF_SIZE = 64 * 1024;

// 【補足】ファイルが previousSize より大きくなっていれば（別プロセス/別処理が追記した場合）、
// 最新の末尾 64KB を読み直して { text, size } を返す。大きくなっていなければ undefined。
// 用途: readLastMatchingLineFieldSync() の最初の末尾読み取り（previousSize=0 で呼ぶ）と、同関数および
// readLastJsonStringField(s)Sync() で、stat と read の間に書き込みが割り込む競合に備えた 1 回だけの
// 上限付き再読み込み。
// fd はファイルディスクリプター（OS が開いたファイルに割り当てる整数）。
function readLatestTailIfGrown(
  fd: number,
  previousSize: number,
  buffer: Buffer,
): { text: string; size: number } | undefined {
  const currentSize = fs.fstatSync(fd).size;
  if (currentSize <= previousSize) return undefined;

  const tailLength = Math.min(currentSize, LITE_READ_BUF_SIZE);
  const tailOffset = currentSize - tailLength;
  const tailBytes = fs.readSync(fd, buffer, 0, tailLength, tailOffset);
  if (tailBytes <= 0) return undefined;

  return {
    text: buffer.toString('utf-8', 0, tailBytes),
    size: currentSize,
  };
}

// ---------------------------------------------------------------------------
// JSON string field extraction — no full parse, works on truncated lines
// JSON 文字列フィールドの抽出 —— 全体をパースせず、途中で切れた行でも動く
// ---------------------------------------------------------------------------

/**
 * Unescape a JSON string value extracted as raw text.
 * Only allocates a new string when escape sequences are present.
 *
 * 日本語
 * 生テキストとして抜き出した JSON 文字列値のエスケープを解除する。
 * エスケープシーケンスがある場合にのみ新しい文字列を割り当てる。
 * 【補足】`"..."` で囲んで JSON.parse に任せる。不正なエスケープなら元の文字列をそのまま返す。
 */
export function unescapeJsonString(raw: string): string {
  if (!raw.includes('\\')) return raw;
  try {
    return JSON.parse(`"${raw}"`);
  } catch {
    return raw;
  }
}

// 【補足】フィールド検索の一致結果。keyOffset: `"key"` の開始位置、valueStart/valueEnd: 値（引用符の内側）の
// 範囲、nextSearchOffset: 次の検索を始める位置（閉じ引用符の直後）。
interface JsonStringFieldMatch {
  keyOffset: number;
  valueStart: number;
  valueEnd: number;
  nextSearchOffset: number;
}

function isInlineJsonWhitespace(char: string | undefined): boolean {
  return char === ' ' || char === '\t';
}

// 【補足】searchFrom 以降で、`"key"` ＋（空白/タブ）＋ `:` ＋（空白/タブ）＋ `"値"` の形をした最初の
// フィールドを探す。値は閉じ引用符まで（`\"` 等のエスケープを考慮）走査し、途中で改行が出たり、
// 閉じ引用符が無いまま終わったりした場合（＝クラッシュ等で途中で切れた行）は一致とみなさない。
// `fieldSearch:` はラベル付き文で、`continue fieldSearch` により内側のループから外側のループの
// 次の反復へ直接進む（Java のラベル付き continue と同じ）。
// 注意: 値が文字列でないフィールド（数値・null 等）は対象外。`"key"` が値の中に現れた場合も
// 形が一致すれば拾ってしまうので、呼び出し側は lineContains 等で行を絞り込む。
function findNextJsonStringField(
  text: string,
  key: string,
  searchFrom: number,
): JsonStringFieldMatch | undefined {
  const quotedKey = `"${key}"`;
  let keyOffset = text.indexOf(quotedKey, searchFrom);

  fieldSearch: while (keyOffset >= 0) {
    let i = keyOffset + quotedKey.length;
    while (isInlineJsonWhitespace(text[i])) i++;

    if (text[i] !== ':') {
      keyOffset = text.indexOf(quotedKey, keyOffset + 1);
      continue;
    }

    i++;
    while (isInlineJsonWhitespace(text[i])) i++;

    if (text[i] !== '"') {
      keyOffset = text.indexOf(quotedKey, keyOffset + 1);
      continue;
    }

    const valueStart = i + 1;
    i = valueStart;
    while (i < text.length) {
      if (text[i] === '\n' || text[i] === '\r') {
        keyOffset = text.indexOf(quotedKey, keyOffset + 1);
        continue fieldSearch;
      }
      if (text[i] === '\\') {
        const nextChar = text[i + 1];
        if (nextChar === undefined || nextChar === '\n' || nextChar === '\r') {
          keyOffset = text.indexOf(quotedKey, keyOffset + 1);
          continue fieldSearch;
        }
        i += 2;
        continue;
      }
      if (text[i] === '"') {
        return {
          keyOffset,
          valueStart,
          valueEnd: i,
          nextSearchOffset: i + 1,
        };
      }
      i++;
    }

    return undefined;
  }

  return undefined;
}

/**
 * Extracts a simple JSON string field value from raw text without full parsing.
 * Allows same-line spaces/tabs around the colon.
 * Returns the first match, or undefined if not found.
 *
 * 日本語
 * 生テキストから、全体をパースせずに単純な JSON 文字列フィールドの値を抜き出す。
 * コロンの前後には同じ行内の空白/タブを許す。
 * 最初の一致を返し、見つからなければ undefined を返す。
 */
export function extractJsonStringField(
  text: string,
  key: string,
): string | undefined {
  const match = findNextJsonStringField(text, key, 0);
  return match
    ? unescapeJsonString(text.slice(match.valueStart, match.valueEnd))
    : undefined;
}

/**
 * Like extractJsonStringField but finds the LAST well-formed occurrence of
 * `primaryKey` and returns every `otherKeys` value extracted from THAT SAME
 * line. Two separate `extractLastJsonStringField` calls can land on different
 * records when an older line contains only one of the fields — this function
 * guarantees the returned fields all come from the same record.
 *
 * Validation: a primary-key match counts only when its string value has a
 * proper closing quote. A crash-truncated trailing record (`"customTitle":"x`
 * with no closing `"`) is ignored — otherwise it could "win" the latest-match
 * race and cause the function to extract secondaries from a partial line
 * where they don't appear.
 *
 * When `lineContains` is provided, only lines containing that substring are
 * considered matches (same semantics as the single-field version).
 *
 * 日本語
 * extractJsonStringField と似ているが、`primaryKey` の「最後の」整形式の出現を探し、その「同じ行」から
 * `otherKeys` の値をすべて抜き出して返す。`extractLastJsonStringField` を 2 回別々に呼ぶと、古い行が
 * 一方のフィールドしか持たない場合に別々のレコードから値を拾ってしまう —— この関数は返すフィールドが
 * すべて同じレコード由来であることを保証する。
 *
 * 検証: primaryKey の一致は、その文字列値に正しい閉じ引用符がある場合にのみ数える。クラッシュで途中で
 * 切れた末尾のレコード（閉じ `"` の無い `"customTitle":"x`）は無視する —— さもないと「最新の一致」の
 * 競争に勝ってしまい、副フィールドが存在しない部分的な行から抜き出そうとしてしまう。
 *
 * `lineContains` が指定された場合、その部分文字列を含む行だけを一致とみなす（単一フィールド版と同じ意味）。
 * 【補足】戻り値は全キーを持つオブジェクトで、見つからないキーの値は undefined。
 * `{ [primaryKey]: undefined }` は計算されたプロパティ名（computed property name）の構文。
 */
export function extractLastJsonStringFields(
  text: string,
  primaryKey: string,
  otherKeys: string[],
  lineContains?: string,
): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = { [primaryKey]: undefined };
  for (const k of otherKeys) out[k] = undefined;

  let bestPrimaryValue: string | undefined;
  let bestLineStart = -1;
  let bestLineEnd = -1;
  let bestOffset = -1;

  let searchFrom = 0;
  while (true) {
    const match = findNextJsonStringField(text, primaryKey, searchFrom);
    if (!match) break;
    searchFrom = match.nextSearchOffset;

    // Keep metadata matches on the same JSONL record.
    // メタデータの一致を同じ JSONL レコード（行）内に留める。
    const lineStart = text.lastIndexOf('\n', match.keyOffset) + 1;
    const eol = text.indexOf('\n', match.keyOffset);
    const lineEnd = eol < 0 ? text.length : eol;
    if (lineContains) {
      const line = text.slice(lineStart, lineEnd);
      if (!line.includes(lineContains)) continue;
    }

    // We accept this match; keep it if it's the latest so far.
    // この一致を採用する。ここまでで最新なら保持する。
    if (match.keyOffset > bestOffset) {
      bestOffset = match.keyOffset;
      bestLineStart = lineStart;
      bestLineEnd = lineEnd;
      bestPrimaryValue = unescapeJsonString(
        text.slice(match.valueStart, match.valueEnd),
      );
    }
  }

  if (bestOffset < 0) return out;
  out[primaryKey] = bestPrimaryValue;
  const line = text.slice(bestLineStart, bestLineEnd);
  for (const k of otherKeys) {
    out[k] = extractJsonStringField(line, k);
  }
  return out;
}

/**
 * The outcome of scanning for a field on the LAST line carrying a marker.
 * Distinguishes "the newest record omits this field" from "no such record
 * was in view" — a difference `extractLastJsonStringField` erases, because
 * it keeps looking at older lines until some line does carry the field.
 *
 * 日本語
 * マーカーを含む「最後の」行でフィールドを探した結果。
 * 「最新のレコードがこのフィールドを省略している」と「そのようなレコードが見える範囲に無かった」を区別する ——
 * `extractLastJsonStringField` はどこかの行がフィールドを持つまで古い行を探し続けるため、この違いが消えてしまう。
 */
export interface LastMatchingLineField {
  /** A line containing the marker was found in the scanned text. （走査したテキスト内にマーカーを含む行が見つかったか。） */
  matched: boolean;
  /** The field's value on that line — `undefined` when the line omits it. （その行でのフィールドの値 —— 行が省略していれば `undefined`。） */
  value: string | undefined;
}

// 【補足】パース済みレコードからフィールドを読む関数の型。呼び出し元が自前の（正式な）パーサーで
// レコードを解釈したい場合に渡す。
export type MatchingRecordFieldReader = (
  record: unknown,
) => LastMatchingLineField;

/**
 * Outcome of {@link readLastMatchingLineFieldSync}. A miss is not one thing:
 * only `absent` proves the record does not exist, and callers that would
 * otherwise fall back to a weaker source need to tell the three apart.
 *
 * 日本語
 * {@link readLastMatchingLineFieldSync} の結果。見つからない場合は 1 種類ではない: レコードが存在しないことを
 * 証明するのは `absent` だけであり、そうでなければより弱い情報源にフォールバックする呼び出し元は、
 * 3 つを区別する必要がある。
 * 【補足】matched を判別子とする判別可能ユニオン（discriminated union）。matched が true なら value を、
 * false なら reason を持つ。
 */
export type LastMatchingLineScan =
  | { matched: true; value: string | undefined }
  | {
      matched: false;
      /**
       * - `absent` — the whole file was scanned and carries no such line.
       * - `out-of-window` — the file is larger than the scan window and the
       *   line is not in the tail; a newer record may exist out of reach.
       * - `unreadable` — the file could not be stat'ed, opened, or read.
       *
       * 日本語
       * - `absent` —— ファイル全体を走査し、そのような行は無かった。
       * - `out-of-window` —— ファイルが走査ウィンドウより大きく、行が末尾に無かった。届かない範囲に
       *   より新しいレコードがあるかもしれない。
       * - `unreadable` —— ファイルを stat・オープン・読み取りできなかった。
       */
      reason: 'absent' | 'out-of-window' | 'unreadable';
    };

/**
 * Reads `key` from the LAST line containing `lineContains`, instead of the
 * last occurrence of `key` across every matching line.
 *
 * For lifecycle records this is the only correct reading. A record set where
 * a later entry legitimately drops the field — a `goal_state` record for a
 * cleared Goal carries `goal: null` and no `objective` — must not be read as
 * "the field is still whatever the previous record said". `matched: true`
 * with `value: undefined` is that answer, and it is different from
 * `matched: false`, which means no such record was in view at all.
 * A crash-truncated line that starts the field but never closes its string is
 * skipped; a well-formed matching line that omits the field remains decisive.
 *
 * A leading partial line contributes only a complete suffix record. Its
 * truncated outer record cannot win, but a later record glued onto that
 * prefix remains recoverable.
 *
 * `readRecordField` lets lifecycle callers interpret complete candidates
 * with their authoritative parser. When that parser is present, a malformed
 * newest marker is decisive and cannot expose an older lifecycle value.
 *
 * 日本語
 * マッチするすべての行にわたる `key` の最後の出現ではなく、`lineContains` を含む「最後の行」から `key` を読む。
 *
 * ライフサイクル系のレコードでは、これが唯一正しい読み方である。後のエントリーが正当にフィールドを
 * 落とすレコード群 —— 例えばクリアされた Goal の `goal_state` レコードは `goal: null` を持ち `objective` を
 * 持たない —— を「フィールドは前のレコードの値のまま」と読んではならない。`matched: true` かつ
 * `value: undefined` がその答えであり、そもそもそのようなレコードが見えなかったことを意味する
 * `matched: false` とは異なる。
 * フィールドを書き始めたが文字列を閉じていない、クラッシュで切れた行はスキップする。フィールドを省略した
 * 整形式のマッチ行は（それが最新なら）決定的なままである。
 *
 * 先頭の部分的な行（バッファの途中から始まる行）は、完全な後半部分のレコードだけを提供する。途中で切れた
 * 外側のレコードが勝つことはないが、その前半部分に連結された後続のレコードは回復できる。
 *
 * `readRecordField` を使うと、ライフサイクル系の呼び出し元は完全な候補を自身の正式なパーサーで解釈できる。
 * そのパーサーがある場合、壊れた最新のマーカーは決定的であり、古いライフサイクル値を露出させることはない。
 * 【補足】処理の流れ（末尾から逆向きに lineContains を探す）:
 * 1. 行全体を JSON.parse できれば、そのレコードで判定する。
 * 2. できなければ（壊れた行・先頭の部分行）、マーカー直前の `{` から後半部分を切り出してパースを試みる。
 * 3. それも駄目なら _recoverObjectsFromLine で行内の完全なオブジェクトを回復して試す。
 * 4. readRecordField 指定時は、マーカーを含む最新行が解釈できなくても「matched: true, value: undefined」で
 *    打ち切る（古い行の値を誤って採用しないため）。
 * - wholeLines: true ならテキストの先頭行も完全な行として扱う（ファイル全体を読めた場合）。
 * - recordMatches: パース済みレコードが本当に対象レコードかを確認する追加の述語。
 */
export function extractJsonStringFieldFromLastMatchingLine(
  text: string,
  lineContains: string,
  key: string,
  wholeLines = false,
  recordMatches?: (record: unknown) => boolean,
  readRecordField?: MatchingRecordFieldReader,
): LastMatchingLineField {
  // 【補足】line の recordStart 位置の `{` が「独立したレコードの開始」になり得るかを判定する。
  // 直前が `[` `,` `:` なら外側の JSON の値の一部なので不可。それ以外は、前半部分を簡易走査して
  // 文字列の内側か、括弧の深さが 0（＝外側の構造の外）であれば可。
  const canStartRecoveredSuffix = (line: string, recordStart: number) => {
    const previous = line.slice(0, recordStart).trimEnd().at(-1);
    if (previous === '[' || previous === ',' || previous === ':') return false;

    let depth = 0;
    let inString = false;
    let escape = false;
    for (let i = 0; i < recordStart; i++) {
      const char = line[i];
      if (escape) {
        escape = false;
      } else if (inString) {
        if (char === '\\') escape = true;
        else if (char === '"') inString = false;
      } else if (char === '"') {
        inString = true;
      } else if (char === '{' || char === '[') {
        depth++;
      } else if (char === '}' || char === ']') {
        depth = Math.max(0, depth - 1);
      }
    }
    return inString || depth === 0;
  };

  const readParsedRecord = (
    parsed: unknown,
    record: string,
  ): LastMatchingLineField | undefined => {
    if (readRecordField) {
      const field = readRecordField(parsed);
      return field.matched ? field : undefined;
    }
    if (recordMatches && !recordMatches(parsed)) return undefined;
    return {
      matched: true,
      value: extractJsonStringField(record, key),
    };
  };

  let searchFrom = text.length;
  while (searchFrom > 0) {
    const hit = text.lastIndexOf(lineContains, searchFrom - 1);
    if (hit < 0) break;
    const lineStart = text.lastIndexOf('\n', hit) + 1;
    const eol = text.indexOf('\n', hit);
    const line = text.slice(lineStart, eol < 0 ? text.length : eol);
    const leadingPartial = !wholeLines && lineStart === 0;
    if (!leadingPartial) {
      try {
        const parsed = JSON.parse(line);
        const field = readParsedRecord(parsed, line);
        if (field) return field;
        searchFrom = lineStart;
        continue;
      } catch {
        // Recover complete records from a malformed physical line below.
        // 壊れた物理行からの完全なレコードの回復は、以下で行う。
      }
    }

    let markerOffset = line.lastIndexOf(lineContains);
    let authoritativeMarkerOffset = markerOffset;
    while (markerOffset >= 0) {
      const recordStart = line.lastIndexOf('{', markerOffset);
      if (recordStart >= 0 && canStartRecoveredSuffix(line, recordStart)) {
        try {
          const parsed = JSON.parse(line.slice(recordStart));
          const record = JSON.stringify(parsed);
          if (record.includes(lineContains)) {
            const field = readParsedRecord(parsed, record);
            if (field) return field;
          }
        } catch {
          // The marker does not belong to a complete suffix record.
          // このマーカーは完全な後半部分のレコードに属していない。
        }
      }
      markerOffset =
        markerOffset === 0
          ? -1
          : line.lastIndexOf(lineContains, markerOffset - 1);
    }

    // 【補足】readRecordField 指定時は、回復したレコードのうち「行内で最新のマーカー位置
    // （authoritativeMarkerOffset）」に対応するものだけを採用する。より古いマーカーのレコードで
    // 最新のものを上書きしないためのチェック。
    if (!leadingPartial) {
      const recovered = _recoverObjectsFromLine<unknown>(line);
      for (let i = recovered.length - 1; i >= 0; i--) {
        const parsed = recovered[i];
        const record = JSON.stringify(parsed);
        if (record.includes(lineContains)) {
          if (readRecordField) {
            const recordOffset = line.lastIndexOf(record);
            if (
              recordOffset < 0 ||
              recordOffset + record.lastIndexOf(lineContains) !==
                authoritativeMarkerOffset
            ) {
              continue;
            }
          }
          const field = readParsedRecord(parsed, record);
          if (field) return field;
          if (readRecordField) {
            authoritativeMarkerOffset = line.lastIndexOf(
              lineContains,
              authoritativeMarkerOffset - 1,
            );
          }
        }
      }
    }

    if (readRecordField) {
      return { matched: true, value: undefined };
    }

    searchFrom = lineStart;
  }
  return { matched: false, value: undefined };
}

/**
 * File-level counterpart of
 * {@link extractJsonStringFieldFromLastMatchingLine}: reads the marker's
 * last line from the tail window only.
 *
 * There is deliberately no head-window fallback. {@link
 * readLastJsonStringFieldSync} can fall back because a title read only ever
 * gets *staler*, never wrong: the head copy of a title is a title the
 * session really had. A lifecycle field is different — a head-window hit on
 * a file larger than the window means an unknown number of later records,
 * including the one that cleared the state, are unreadable, so the value
 * cannot be trusted. `reason: 'absent'` reports that the scan saw the whole
 * file, which is what lets a caller tell "no such record exists" from "no
 * such record was reachable".
 *
 * Worst-case I/O: 1 × LITE_READ_BUF_SIZE per file (plus one re-read when a
 * concurrent writer grows the file, matching the sibling reader's bound).
 *
 * 日本語
 * {@link extractJsonStringFieldFromLastMatchingLine} のファイル版: マーカーを含む最後の行を、
 * 末尾ウィンドウだけから読む。
 *
 * 先頭ウィンドウへのフォールバックは意図的に無い。{@link readLastJsonStringFieldSync} がフォールバック
 * できるのは、タイトルの読み取りは「古く」なることはあっても「間違う」ことはないからである: 先頭にある
 * タイトルは、そのセッションが実際に持っていたタイトルである。ライフサイクル系のフィールドは違う ——
 * ウィンドウより大きなファイルで先頭ウィンドウに当たったということは、状態をクリアしたものを含め、
 * 後続の不明な数のレコードが読めないということであり、その値は信頼できない。`reason: 'absent'` は
 * 走査がファイル全体を見たことを報告し、呼び出し元が「そのようなレコードは存在しない」と
 * 「そのようなレコードに届かなかった」を区別できるようにする。
 *
 * 最悪の I/O: ファイルあたり 1 × LITE_READ_BUF_SIZE（同時に書き込む者がファイルを伸ばした場合は
 * もう 1 回の再読み込みが加わり、兄弟の読み取り関数と同じ上限になる）。
 * 【補足】scratchBuffer: 多数のファイルを順に読むとき、呼び出し元が使い回すバッファ（割り当て削減）。
 */
export function readLastMatchingLineFieldSync(
  filePath: string,
  lineContains: string,
  key: string,
  scratchBuffer?: Buffer,
  recordMatches?: (record: unknown) => boolean,
  readRecordField?: MatchingRecordFieldReader,
): LastMatchingLineScan {
  let fd: number | undefined;
  try {
    const stats = fs.statSync(filePath);
    const fileSize = stats.size;
    if (fileSize === 0) return { matched: false, reason: 'absent' };

    fd = openSyncNoFollow(filePath);
    const buffer =
      scratchBuffer && scratchBuffer.length >= LITE_READ_BUF_SIZE
        ? scratchBuffer
        : Buffer.alloc(LITE_READ_BUF_SIZE);

    const scanTail = (tail: {
      text: string;
      size: number;
    }): LastMatchingLineScan => {
      const hit = extractJsonStringFieldFromLastMatchingLine(
        tail.text,
        lineContains,
        key,
        tail.size <= LITE_READ_BUF_SIZE,
        recordMatches,
        readRecordField,
      );
      if (hit.matched) return { matched: true, value: hit.value };
      return tail.size <= LITE_READ_BUF_SIZE
        ? { matched: false, reason: 'absent' }
        : { matched: false, reason: 'out-of-window' };
    };

    const firstTail = readLatestTailIfGrown(fd, 0, buffer);
    if (!firstTail) return { matched: false, reason: 'unreadable' };
    const fromTail = scanTail(firstTail);
    if (fromTail.matched) return fromTail;

    // A concurrent writer may have appended a newer lifecycle record between
    // the stat and the read; one bounded re-read catches it.
    // stat と read の間に、同時に書き込む者がより新しいライフサイクルレコードを追記したかもしれない。
    // 上限付きの 1 回の再読み込みでそれを捕まえる。
    // 【補足】最初の読み取りでファイル全体が見えて（absent）、伸びた分も 64KB 以内なら、
    // 伸びた後の末尾ウィンドウで全追記分を見たことになるので absent と判断してよい。
    const grownTail = readLatestTailIfGrown(fd, firstTail.size, buffer);
    if (grownTail) {
      const fromGrownTail = scanTail(grownTail);
      if (fromGrownTail.matched) return fromGrownTail;
      if (
        fromTail.reason === 'absent' &&
        fromGrownTail.reason === 'out-of-window' &&
        grownTail.size - firstTail.size <= LITE_READ_BUF_SIZE
      ) {
        return { matched: false, reason: 'absent' };
      }
      return fromGrownTail;
    }

    return fromTail;
  } catch {
    return { matched: false, reason: 'unreadable' };
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // best-effort: the result is already decided
        // ベストエフォート: 結果はすでに決まっている（クローズ失敗は無視する）
      }
    }
  }
}

/**
 * Like extractJsonStringField but finds the LAST occurrence.
 * Useful for fields that are appended (customTitle, aiTitle, etc.)
 * where the most recent entry should win.
 *
 * When `lineContains` is provided, only matches on lines that also contain
 * the given substring are considered. This prevents false matches from user
 * content that happens to contain the same key pattern.
 *
 * 日本語
 * extractJsonStringField と似ているが、「最後の」出現を探す。
 * 追記されていくフィールド（customTitle、aiTitle など）で、最新のエントリーを優先したい場合に便利。
 *
 * `lineContains` が指定された場合、その部分文字列も含む行での一致だけを考慮する。これにより、
 * たまたま同じキーのパターンを含むユーザーの内容（会話本文）による誤一致を防ぐ。
 */
export function extractLastJsonStringField(
  text: string,
  key: string,
  lineContains?: string,
): string | undefined {
  let lastValue: string | undefined;
  let lastOffset = -1;
  let searchFrom = 0;
  while (true) {
    const match = findNextJsonStringField(text, key, searchFrom);
    if (!match) break;
    searchFrom = match.nextSearchOffset;

    // If lineContains is specified, verify the current line contains it
    // lineContains が指定されていれば、現在の行がそれを含むことを確認する
    if (lineContains) {
      const lineStart = text.lastIndexOf('\n', match.keyOffset) + 1;
      const lineEnd = text.indexOf('\n', match.keyOffset);
      const line = text.slice(lineStart, lineEnd < 0 ? text.length : lineEnd);
      if (!line.includes(lineContains)) {
        continue;
      }
    }

    if (match.keyOffset > lastOffset) {
      lastValue = unescapeJsonString(
        text.slice(match.valueStart, match.valueEnd),
      );
      lastOffset = match.keyOffset;
    }
  }
  return lastValue;
}

// ---------------------------------------------------------------------------
// File I/O — tail-first scan with head-window fallback
// ファイル I/O —— 末尾を先に走査し、先頭ウィンドウにフォールバックする
// ---------------------------------------------------------------------------

/**
 * Reads a JSON string field value from a JSONL file, returning the latest
 * occurrence (last in file order).
 *
 * Two bounded windows, never a full-file scan:
 *   1. Scan the last LITE_READ_BUF_SIZE bytes of the file. This is the
 *      common path because `ChatRecordingService` re-anchors metadata
 *      records to EOF every 32KB (the title re-anchor threshold, below
 *      the tail-window size) and on every lifecycle event (turn end,
 *      session switch, shutdown, resume).
 *   2. If the tail has no match, scan the FIRST LITE_READ_BUF_SIZE bytes
 *      of the file. The metadata record set on a brand-new session lands
 *      near offset 0 before any user/assistant turns push it forward, so
 *      the head window catches the legacy case where a session was
 *      created on a build prior to the re-anchor invariant.
 *
 * If neither window contains the field, returns `undefined`. Callers
 * that need a stronger guarantee must arrange for the writer to
 * maintain the head-or-tail invariant — by design we never trade
 * picker latency for completeness here.
 *
 * Normal worst-case I/O: 2 × LITE_READ_BUF_SIZE = 128KB per file.
 * If a concurrent writer grows the file between the initial stat and a
 * tail miss, we do one extra latest-tail read to catch a fresh EOF anchor
 * while preserving a fixed retry bound.
 *
 * @param lineContains Optional substring that must appear on the same line
 *   as the matched field. See {@link extractLastJsonStringField}.
 * @param scratchBuffer Optional caller-owned Buffer reused across many
 *   files in the same listing pass. Must be at least
 *   {@link LITE_READ_BUF_SIZE} bytes; only the leading `length` bytes
 *   are touched and decoded each call, so old data past the read region
 *   is never observed (we never read past the bytes we just wrote).
 *   The same buffer backs both the tail and head reads — they happen
 *   sequentially, so reuse is safe. When omitted, the function
 *   allocates per-call — preserves the simple call site for one-off
 *   reads (rename, single-session lookup) while letting `listSessions`
 *   skip the per-file alloc.
 *
 * 日本語
 * JSONL ファイルから JSON 文字列フィールドの値を読み、最新の出現（ファイル順で最後のもの）を返す。
 *
 * 上限のある 2 つのウィンドウだけを使い、ファイル全体は決して走査しない:
 *   1. ファイルの最後の LITE_READ_BUF_SIZE バイトを走査する。これが通常の経路である。
 *      `ChatRecordingService` が 32KB ごと（タイトルの再アンカー閾値で、末尾ウィンドウのサイズより小さい）、
 *      および各ライフサイクルイベント（ターン終了、セッション切り替え、シャットダウン、再開）のたびに、
 *      メタデータレコードを EOF（ファイル末尾）に再アンカー（再書き込み）するため。
 *   2. 末尾に一致が無ければ、ファイルの最初の LITE_READ_BUF_SIZE バイトを走査する。新しいセッションで
 *      設定されたメタデータレコードは、ユーザー/アシスタントのターンに押し出される前はオフセット 0 付近に
 *      置かれるので、再アンカーの不変条件より前のビルドで作られたセッション（旧来のケース）を先頭ウィンドウで拾える。
 *
 * どちらのウィンドウにもフィールドが無ければ `undefined` を返す。より強い保証が必要な呼び出し元は、
 * 書き込み側が先頭または末尾の不変条件を維持するよう手配しなければならない —— 設計上、ここで
 * ピッカーの応答速度を網羅性と引き換えにすることはしない。
 *
 * 通常の最悪 I/O: ファイルあたり 2 × LITE_READ_BUF_SIZE = 128KB。
 * 最初の stat から末尾での不一致までの間に、同時に書き込む者がファイルを伸ばした場合は、新しい EOF アンカーを
 * 捕まえるために最新の末尾をもう 1 回読む。再試行回数の上限は固定のまま保つ。
 *
 * @param lineContains 一致したフィールドと同じ行に現れなければならない任意の部分文字列。
 *   {@link extractLastJsonStringField} を参照。
 * @param scratchBuffer 同じ一覧処理で多数のファイルに再利用する、呼び出し元所有の任意の Buffer。
 *   {@link LITE_READ_BUF_SIZE} バイト以上必要。各呼び出しでは先頭の `length` バイトだけを書き込み・
 *   デコードするので、読み取り範囲より後ろの古いデータを見ることはない（今書いたバイトより先は読まない）。
 *   同じバッファを末尾と先頭の読み取りの両方に使う —— 順番に行うので再利用は安全。省略した場合は
 *   呼び出しごとに割り当てる —— 単発の読み取り（名前変更、単一セッションの検索）の呼び出しを簡潔に保ちつつ、
 *   `listSessions` はファイルごとの割り当てを省ける。
 */
export function readLastJsonStringFieldSync(
  filePath: string,
  key: string,
  lineContains?: string,
  scratchBuffer?: Buffer,
): string | undefined {
  let fd: number | undefined;
  try {
    const stats = fs.statSync(filePath);
    const fileSize = stats.size;
    if (fileSize === 0) return undefined;

    // O_NOFOLLOW (or the compensating identity check where the flag does
    // not exist, e.g. Windows) refuses a symlink planted over the session
    // file — defense in depth so a planted link can't redirect a metadata
    // read to an unrelated file (#8227).
    // O_NOFOLLOW（そのフラグが無い環境、例えば Windows では代替の同一性チェック）により、セッション
    // ファイルの位置に仕込まれたシンボリックリンクを拒否する —— 仕込まれたリンクでメタデータの読み取りを
    // 無関係なファイルへ誘導されないための多層防御（#8227）。
    fd = openSyncNoFollow(filePath);

    // Phase 1: tail window — fast path. This is where every well-behaved
    // session keeps its current title (ChatRecordingService re-anchors
    // it within the tail window).
    // フェーズ 1: 末尾ウィンドウ —— 高速経路。正常なセッションはすべて現在のタイトルをここに置いている
    // （ChatRecordingService が末尾ウィンドウ内に再アンカーする）。
    const tailLength = Math.min(fileSize, LITE_READ_BUF_SIZE);
    const tailOffset = fileSize - tailLength;
    const buffer =
      scratchBuffer && scratchBuffer.length >= LITE_READ_BUF_SIZE
        ? scratchBuffer
        : Buffer.alloc(LITE_READ_BUF_SIZE);
    const tailBytes = fs.readSync(fd, buffer, 0, tailLength, tailOffset);
    if (tailBytes > 0) {
      const tailText = buffer.toString('utf-8', 0, tailBytes);
      const tailHit = extractLastJsonStringField(tailText, key, lineContains);
      if (tailHit !== undefined) {
        return tailHit;
      }
    }

    const grownTail = readLatestTailIfGrown(fd, fileSize, buffer);
    if (grownTail !== undefined) {
      const grownHit = extractLastJsonStringField(
        grownTail.text,
        key,
        lineContains,
      );
      if (grownHit !== undefined) {
        return grownHit;
      }
    }

    // If the whole file fit in the tail window, head == tail; nothing more
    // to do.
    // ファイル全体が末尾ウィンドウに収まっていれば、先頭＝末尾なので、これ以上することは無い。
    if (tailOffset === 0) return undefined;

    // Phase 2: head window — fallback for legacy sessions and the
    // edge case where the title got written near offset 0 and the
    // re-anchor invariant hasn't kicked in yet (e.g. a session
    // recorded by a build that predates the re-anchor logic).
    // フェーズ 2: 先頭ウィンドウ —— 旧来のセッションと、タイトルがオフセット 0 付近に書かれ、まだ
    // 再アンカーの不変条件が効いていないエッジケース（例: 再アンカーのロジックより前のビルドで記録された
    // セッション）へのフォールバック。
    const headLength = Math.min(fileSize, LITE_READ_BUF_SIZE);
    const headBytes = fs.readSync(fd, buffer, 0, headLength, 0);
    if (headBytes > 0) {
      const rawHead = buffer.toString('utf-8', 0, headBytes);
      // Drop the trailing partial line: a record that started inside the
      // head window but whose closing quote lives past 64KB would be
      // silently skipped by the extractor (no terminating `"` before EOS).
      // For boundary-straddling pre-invariant records, that means the title
      // is lost. Truncating at the last newline keeps us on whole lines.
      // 末尾の不完全な行を捨てる: 先頭ウィンドウ内で始まり、閉じ引用符が 64KB より後ろにあるレコードは、
      // 抽出関数によって黙ってスキップされる（文字列の終わりより前に終端の `"` が無いため）。
      // 境界をまたぐ不変条件以前のレコードでは、タイトルが失われることになる。最後の改行で切り詰めれば、
      // 完全な行だけを扱える。
      const headText =
        headBytes < fileSize
          ? rawHead.slice(0, rawHead.lastIndexOf('\n') + 1)
          : rawHead;
      const headHit = extractLastJsonStringField(headText, key, lineContains);
      if (headHit !== undefined) {
        return headHit;
      }
    }

    return undefined;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // best-effort: we already have our result (or decided there is none)
        // ベストエフォート: 結果はすでに得ている（または無いと判断済み）
      }
    }
  }
}

/**
 * Like {@link readLastJsonStringFieldSync} but extracts multiple fields from
 * the same matching line atomically (single file scan, consistent pair).
 *
 * The primary key determines the "winning" line (latest occurrence on a line
 * that also contains `lineContains`). Every other requested field is pulled
 * from that same line — never from an earlier or later record — so callers
 * get a consistent record snapshot. Useful when a record pairs a payload
 * field with its metadata (e.g. `customTitle` + `titleSource`).
 *
 * Missing fields (primary or secondary) appear in the returned object with
 * value `undefined`. I/O errors yield `undefined` for every key.
 *
 * 日本語
 * {@link readLastJsonStringFieldSync} と似ているが、同じ一致行から複数のフィールドを不可分に
 * （1 回のファイル走査で、整合した組として）抜き出す。
 *
 * 主キー（primaryKey）が「勝つ」行を決める（`lineContains` も含む行での最新の出現）。要求された他の
 * フィールドはすべてその同じ行から取り出す —— それより前や後のレコードからは決して取らない —— ので、
 * 呼び出し元は整合したレコードのスナップショットを得られる。ペイロードのフィールドとそのメタデータが
 * 対になったレコード（例: `customTitle` + `titleSource`）で便利。
 *
 * 見つからないフィールド（主・副とも）は、返されるオブジェクトに値 `undefined` として現れる。
 * I/O エラーの場合はすべてのキーが `undefined` になる。
 */
export function readLastJsonStringFieldsSync(
  filePath: string,
  primaryKey: string,
  otherKeys: string[],
  lineContains?: string,
  scratchBuffer?: Buffer,
): Record<string, string | undefined> {
  const emptyResult: Record<string, string | undefined> = {};
  emptyResult[primaryKey] = undefined;
  for (const k of otherKeys) emptyResult[k] = undefined;

  let fd: number | undefined;
  try {
    const stats = fs.statSync(filePath);
    const fileSize = stats.size;
    if (fileSize === 0) return emptyResult;

    // O_NOFOLLOW (or the compensating identity check where the flag does
    // not exist, e.g. Windows) refuses a symlink planted over the session
    // file — defense in depth so a planted link can't redirect a metadata
    // read to an unrelated file (#8227).
    // （単一フィールド版と同じ）シンボリックリンクを拒否してオープンする多層防御（#8227）。
    fd = openSyncNoFollow(filePath);

    // Phase 1: tail window fast path. See the single-field variant for
    // the head-or-tail invariant and buffer-pool semantics.
    // フェーズ 1: 末尾ウィンドウの高速経路。先頭または末尾の不変条件とバッファ使い回しの意味については
    // 単一フィールド版を参照。
    const tailLength = Math.min(fileSize, LITE_READ_BUF_SIZE);
    const tailOffset = fileSize - tailLength;
    const buffer =
      scratchBuffer && scratchBuffer.length >= LITE_READ_BUF_SIZE
        ? scratchBuffer
        : Buffer.alloc(LITE_READ_BUF_SIZE);
    const tailBytes = fs.readSync(fd, buffer, 0, tailLength, tailOffset);
    if (tailBytes > 0) {
      const tailText = buffer.toString('utf-8', 0, tailBytes);
      const hit = extractLastJsonStringFields(
        tailText,
        primaryKey,
        otherKeys,
        lineContains,
      );
      if (hit[primaryKey] !== undefined) return hit;
    }

    const grownTail = readLatestTailIfGrown(fd, fileSize, buffer);
    if (grownTail !== undefined) {
      const hit = extractLastJsonStringFields(
        grownTail.text,
        primaryKey,
        otherKeys,
        lineContains,
      );
      if (hit[primaryKey] !== undefined) return hit;
    }

    if (tailOffset === 0) return emptyResult;

    // Phase 2: head window — fallback for legacy sessions written
    // before the title-anchor invariant existed.
    // フェーズ 2: 先頭ウィンドウ —— タイトルアンカーの不変条件ができる前に書かれた旧来のセッションへのフォールバック。
    const headLength = Math.min(fileSize, LITE_READ_BUF_SIZE);
    const headBytes = fs.readSync(fd, buffer, 0, headLength, 0);
    if (headBytes > 0) {
      const rawHead = buffer.toString('utf-8', 0, headBytes);
      // Truncate to whole lines — see the single-field variant for why.
      // 完全な行に切り詰める —— 理由は単一フィールド版を参照。
      const headText =
        headBytes < fileSize
          ? rawHead.slice(0, rawHead.lastIndexOf('\n') + 1)
          : rawHead;
      const hit = extractLastJsonStringFields(
        headText,
        primaryKey,
        otherKeys,
        lineContains,
      );
      if (hit[primaryKey] !== undefined) return hit;
    }

    return emptyResult;
  } catch {
    return emptyResult;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // best-effort
        // ベストエフォート
      }
    }
  }
}

// 【補足】従来形式（レガシー）のセッションファイルからタイトル情報を読む。
// `"subtype":"custom_title"` を含む最新の行から customTitle とその由来 titleSource
// （'auto' = AI が自動生成 / 'manual' = ユーザーが /rename 等で設定）を同じレコードから取り出す。
// 呼び出し元: packages/core/src/services/sessionService.ts（セッション一覧のタイトル表示）など。
export function readSessionTitleInfoFromFileSync(
  filePath: string,
  scratchBuffer?: Buffer,
): { title?: string; source?: 'auto' | 'manual' } {
  const hit = readLastJsonStringFieldsSync(
    filePath,
    'customTitle',
    ['titleSource'],
    '"subtype":"custom_title"',
    scratchBuffer,
  );
  const title = hit['customTitle'];
  if (!title) return {};
  const rawSource = hit['titleSource'];
  const source =
    rawSource === 'auto' || rawSource === 'manual' ? rawSource : undefined;
  return { title, source };
}

/**
 * The Managed session key for a locally stored session.
 *
 * The key addresses both the log's records and the resource bodies they
 * reference, so the writer and every reader must derive it identically -- a
 * second derivation that disagreed would leave published bodies unreadable.
 * Structurally a `ManagedSessionKey`, defined here so `utils/` stays a leaf.
 *
 * 日本語
 * ローカルに保存されたセッションの Managed セッションキー。
 *
 * このキーはログのレコードと、それらが参照するリソース本体の両方を指し示すので、書き込み側とすべての
 * 読み取り側はまったく同じ方法で導出しなければならない —— 食い違う 2 つ目の導出があると、公開済みの
 * 本体が読めなくなる。構造的には `ManagedSessionKey` だが、`utils/` を依存の末端（leaf）に保つため
 * ここで定義している。
 * 【補足】tenantId は常に 'local'、workspaceId はプロジェクトルートのハッシュ。
 * TypeScript は構造的型付け（structural typing）なので、同じ形のオブジェクトなら型名が違っても代入できる。
 */
export function localManagedSessionKey(
  projectRoot: string,
  sessionId: string,
): { tenantId: string; workspaceId: string; sessionId: string } {
  return {
    tenantId: 'local',
    workspaceId: getProjectHash(projectRoot),
    sessionId,
  };
}

/**
 * Session-owned Managed resources live beside the session under the controlled
 * runtime base directory. Defined here so `utils/` stays a leaf layer and the
 * resource store and this reader cannot drift apart.
 *
 * 日本語
 * セッションが所有する Managed リソースは、管理されたランタイムのベースディレクトリ配下で、セッションの
 * 隣に置かれる。`utils/` を末端の層に保ち、リソースストアとこの読み取り処理が食い違わないよう、ここで定義する。
 * 【補足】sessionId がパス区切りや `..` を含むとディレクトリトラバーサル（意図しない場所への到達）に
 * なり得るため、単一のパス要素であることを検査してから `<base>/resources/<sessionId>` を返す。
 */
export function managedSessionResourceRoot(
  runtimeBaseDir: string,
  sessionId: string,
): string {
  if (!isSinglePathSegment(sessionId)) {
    throw new Error('sessionId must be a single path segment.');
  }
  return path.join(runtimeBaseDir, 'resources', sessionId);
}

/**
 * Checked directly rather than through `path.basename` so the guard holds even
 * where `node:path` is stubbed, and so it cannot be weakened by a platform's
 * separator handling.
 *
 * 日本語
 * `path.basename` を使わず直接チェックする。`node:path` がスタブ化されている環境でもガードが成り立ち、
 * またプラットフォームごとの区切り文字の扱いによって弱められないようにするため。
 * 【補足】空文字、`/` や `\` を含むもの、`.`、`..` を拒否する。
 */
export function isSinglePathSegment(value: string): boolean {
  return (
    value.length > 0 && !/[/\\]/.test(value) && value !== '.' && value !== '..'
  );
}

// 【補足】Managed セッション形式のレコードを見分けるための subtype 名と、行の絞り込みに使う
// 文字列マーカー（JSON.parse 前の高速な事前フィルター）。
const MANAGED_HEADER_SUBTYPE = 'managed_session_header_v1';
const MANAGED_HEADER_MARKER = `"subtype":"${MANAGED_HEADER_SUBTYPE}"`;
const EXECUTION_ENGINE_SUBTYPE = 'session_execution_engine';
const MANAGED_METADATA_MARKER = '"domain":"session_metadata"';
const MANAGED_SOURCE_MARKER = '"domain":"session_source"';

// 【補足】テキスト（複数行の JSONL）から、marker を含み「コミット済み」の domain イベント行のうち最新のものを返す。
// Managed セッションのログでは、イベント（managed_session_event_v1）を書いた後に、その連番範囲
// （firstSequence〜lastSequence）を確定するコミットレコード（managed_session_commit_v1）を書く。
// 末尾から逆向きに走査し、まずコミットレコードで範囲を得て、その範囲内の 'domain.committed' イベントで
// marker を含む行を探す。コミットされていない（書きかけの）イベントは無視される。
// 最後の行は不完全な可能性があるので pop() で捨てる。JSON.parse の例外は呼び出し元の catch に任せる。
function lastCommittedDomainLine(
  text: string,
  marker: string,
): string | undefined {
  const lines = text.split('\n');
  lines.pop();
  let committed: { firstSequence: number; lastSequence: number } | undefined;
  for (let index = lines.length - 1; index >= 0; index--) {
    const line = lines[index];
    const record = JSON.parse(line) as {
      subtype?: string;
      managedSession?: {
        firstSequence?: number;
        lastSequence?: number;
        eventCount?: number;
        sequence?: number;
        kind?: string;
      };
    };
    const body = record.managedSession;
    if (record.subtype === 'managed_session_commit_v1') {
      const first = body?.firstSequence;
      const last = body?.lastSequence;
      committed =
        Number.isSafeInteger(first) &&
        Number.isSafeInteger(last) &&
        first! > 0 &&
        last! >= first! &&
        body?.eventCount === last! - first! + 1
          ? { firstSequence: first!, lastSequence: last! }
          : undefined;
    } else if (
      committed !== undefined &&
      record.subtype === 'managed_session_event_v1' &&
      body?.kind === 'domain.committed' &&
      Number.isSafeInteger(body.sequence) &&
      body.sequence! >= committed.firstSequence &&
      body.sequence! <= committed.lastSequence &&
      line.includes(marker)
    ) {
      return line;
    }
  }
  return undefined;
}

/**
 * True when the transcript carries a Managed Session header.
 *
 * A positive identification, unlike the execution-engine reader, which reports
 * `unavailable` for any transcript with a completeness diagnostic and so cannot
 * gate legacy-only operations without regressing legacy sessions.
 *
 * The header must parse as a record of its own subtype: literal marker text
 * left in a legacy line by an interrupted or glued append does not make the
 * transcript Managed.
 *
 * 日本語
 * トランスクリプトが Managed セッションのヘッダーを持つなら true。
 *
 * 積極的な識別である。実行エンジンの読み取り処理は、完全性の診断があるトランスクリプトには
 * `unavailable` を報告するため、従来（Legacy）セッションを後退させずに Legacy 専用の操作を制限する
 * ゲートとしては使えない —— それとは異なる。
 *
 * ヘッダーは、それ自身の subtype のレコードとしてパースできなければならない: 中断された追記や連結された
 * 追記によって従来形式の行に残ったマーカー文字列は、トランスクリプトを Managed にしない。
 * 【補足】先頭 64KB でヘッダーを探し、無ければローカルジャーナル（スナップショット形式）のヘッダーを確認する。
 */
export function isManagedSessionTranscriptSync(
  filePath: string,
  scratchBuffer?: Buffer,
): boolean {
  const head = readTranscriptHeadSync(filePath, scratchBuffer);
  if (head === undefined) return false;
  if (headCarriesManagedHeader(head, filePath)) return true;
  try {
    return readLocalJournalHeader(filePath) !== undefined;
  } catch {
    return false;
  }
}

/** True for a parsed record that is itself the Managed Session header. （パース済みレコードがそれ自体 Managed セッションのヘッダーなら true。） */
function isManagedHeaderRecord(record: unknown): boolean {
  if (!record || typeof record !== 'object') return false;
  const { type, subtype } = record as Record<string, unknown>;
  return type === 'system' && subtype === MANAGED_HEADER_SUBTYPE;
}

/**
 * The first Managed header record of the head, when one parses. Lines are
 * parsed the way the owner reader parses them — a `\u`-spelled marker
 * counts, raw marker text inside an unparseable or glued line does not.
 *
 * 日本語
 * パースできる場合、先頭部分にある最初の Managed ヘッダーレコード。行は所有者の読み取り処理と同じ方法で
 * パースする —— `\u` で綴られたマーカーは数えるが、パースできない行や連結された行の中の生のマーカー文字列は
 * 数えない。
 * 【補足】JSON では文字 `s` を `\u0073` のように Unicode エスケープでも書けるため、`\u` を含む行は
 * マーカー文字列が見つからなくてもパースして確認する。
 */
function findManagedHeaderRecord(
  head: string,
  filePath: string,
): Record<string, unknown> | undefined {
  for (const line of head.split('\n')) {
    if (!line.includes(MANAGED_HEADER_MARKER) && !line.includes('\\u')) {
      continue;
    }
    const record = parseLineTolerantWithIntegrity(line, filePath).records.find(
      isManagedHeaderRecord,
    );
    if (record !== undefined) return record as Record<string, unknown>;
  }
  return undefined;
}

function headCarriesManagedHeader(head: string, filePath: string): boolean {
  return findManagedHeaderRecord(head, filePath) !== undefined;
}

/**
 * True when the transcript positively identifies as owned by the Managed
 * engine: it carries the Managed Session header, or an execution-engine owner
 * record naming `managed`. A large first owner may extend beyond the display
 * window, so it is read as one bounded control record when needed.
 *
 * Lines are parsed the way the owner reader parses them, so an owner record
 * that parses whole counts even when another record shares its line. A line
 * is parsed only when it could name the owner subtype: literally, or through a
 * `\u` escape, the only JSON escape that can spell its letters and
 * underscores.
 *
 * Gates executing, recording, renaming and forking a session with Legacy.
 * Operations that depend on the Managed Session log format use
 * {@link isManagedSessionTranscriptSync}: an owner record alone is no log.
 *
 * 日本語
 * トランスクリプトが Managed エンジンの所有であると積極的に識別できるなら true: Managed セッションの
 * ヘッダーを持つか、`managed` を指名する実行エンジンの所有者レコードを持つ場合。大きな最初の所有者レコードは
 * 表示用ウィンドウを超えることがあるので、必要なら上限付きの制御レコード 1 件として読む。
 *
 * 行は所有者の読み取り処理と同じ方法でパースするので、所有者レコードが丸ごとパースできれば、他のレコードと
 * 同じ行を共有していても数える。行をパースするのは、その行が所有者の subtype を指名し得る場合だけ: 文字どおりに、
 * または `\u` エスケープ（その文字やアンダースコアを綴れる唯一の JSON エスケープ）を通じて。
 *
 * Legacy でのセッションの実行・記録・名前変更・フォークを制限する（ゲートする）。
 * Managed セッションのログ形式に依存する操作は {@link isManagedSessionTranscriptSync} を使う:
 * 所有者レコードだけではログにならない。
 */
export function isManagedExecutionTranscriptSync(filePath: string): boolean {
  return readManagedExecutionEvidenceSync(filePath) === true;
}

/**
 * The evidence {@link isManagedExecutionTranscriptSync} looks for, telling a
 * transcript whose head cannot be read (`undefined`) apart from one that is
 * missing or empty (`false`).
 *
 * 日本語
 * {@link isManagedExecutionTranscriptSync} が探す証拠。先頭が読めないトランスクリプト（`undefined`）と、
 * 存在しないか空のトランスクリプト（`false`）を区別する。
 * 【補足】戻り値は true / false / undefined の 3 値。ENOENT（ファイルが無い）は false、それ以外の
 * 読み取りエラーは undefined（判断不能）。
 */
export function readManagedExecutionEvidenceSync(
  filePath: string,
): boolean | undefined {
  let head: string;
  try {
    head = readTranscriptHeadOrThrowSync(filePath);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT'
      ? false
      : undefined;
  }
  // One parse pass serves both gates; a line is parsed only when it could
  // name the header subtype (the wrapped marker) or the owner subtype (the
  // bare string), literally or through a `\u` escape.
  // 1 回のパースで両方のゲートに使う。行をパースするのは、ヘッダーの subtype（引用符付きのマーカー）
  // または所有者の subtype（裸の文字列）を、文字どおりまたは `\u` エスケープで指名し得る場合だけ。
  const found = head.split('\n').some((line) => {
    if (
      !line.includes(MANAGED_HEADER_MARKER) &&
      !line.includes(EXECUTION_ENGINE_SUBTYPE) &&
      !line.includes('\\u')
    ) {
      return false;
    }
    const { records } = parseLineTolerantWithIntegrity(line, filePath);
    return (
      records.some(isManagedHeaderRecord) || records.some(isManagedOwnerRecord)
    );
  });
  if (found) return true;
  try {
    const first = readLocalJournalFirstLine(filePath);
    if (first === undefined) return false;
    const { records } = parseLineTolerantWithIntegrity(first, filePath);
    return (
      records.some(isManagedHeaderRecord) || records.some(isManagedOwnerRecord)
    );
  } catch (error) {
    return error instanceof ManagedSessionRecordError ||
      (error as NodeJS.ErrnoException).code === 'ENOENT'
      ? false
      : undefined;
  }
}

/**
 * True for a parsed transcript record that names the Managed engine as the
 * owner: a system record of the execution-engine subtype whose payload
 * engine is `managed`. It is the one definition of that positive evidence.
 * The owner reader validates owner records more strictly and reports one it
 * rejects as unavailable, never as Legacy.
 *
 * 日本語
 * パース済みのトランスクリプトのレコードが Managed エンジンを所有者として指名していれば true:
 * 実行エンジンの subtype を持つ system レコードで、ペイロードの engine が `managed` のもの。
 * この積極的な証拠の唯一の定義である。所有者の読み取り処理は所有者レコードをより厳密に検証し、拒否したものは
 * Legacy ではなく unavailable として報告する。
 */
export function isManagedOwnerRecord(record: unknown): boolean {
  if (!record || typeof record !== 'object') return false;
  const { type, subtype, systemPayload } = record as Record<string, unknown>;
  return (
    type === 'system' &&
    subtype === EXECUTION_ENGINE_SUBTYPE &&
    !!systemPayload &&
    typeof systemPayload === 'object' &&
    (systemPayload as Record<string, unknown>)['engine'] === 'managed'
  );
}

// 【補足】先頭ウィンドウを読む（例外を投げない版）。空ファイルや読み取りエラーは undefined。
function readTranscriptHeadSync(
  filePath: string,
  scratchBuffer?: Buffer,
): string | undefined {
  try {
    const head = readTranscriptHeadOrThrowSync(filePath, scratchBuffer);
    return head === '' ? undefined : head;
  } catch {
    return undefined;
  }
}

/** The head window, or `''` for an empty transcript; throws when unreadable. （先頭ウィンドウ。空のトランスクリプトなら `''`。読めなければ例外を投げる。） */
function readTranscriptHeadOrThrowSync(
  filePath: string,
  scratchBuffer?: Buffer,
): string {
  let fd: number | undefined;
  try {
    const fileSize = fs.statSync(filePath).size;
    if (fileSize === 0) return '';
    fd = openSyncNoFollow(filePath);
    const buffer =
      scratchBuffer && scratchBuffer.length >= LITE_READ_BUF_SIZE
        ? scratchBuffer
        : Buffer.alloc(LITE_READ_BUF_SIZE);
    const length = Math.min(fileSize, LITE_READ_BUF_SIZE);
    const read = fs.readSync(fd, buffer, 0, length, 0);
    return buffer.toString('utf-8', 0, read);
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        /* best-effort （ベストエフォート: クローズ失敗は無視する） */
      }
    }
  }
}

/**
 * Managed sessions keep their title in a committed `session_metadata` domain
 * record whose body lives in the resource store, so the legacy scan for a
 * `custom_title` record finds nothing and would report a blank title.
 *
 * Returns `undefined` when the transcript is not Managed, so the caller falls
 * back to the legacy reader. Returns `{}` for a Managed session that was never
 * renamed, which genuinely has no custom title. Display stays tolerant: an
 * unreadable body yields `{}` rather than throwing into the session list.
 *
 * Ordinary layouts use head/tail windows; snapshot layouts read their complete
 * committed tail and manifest anchor.
 *
 * 日本語
 * Managed セッションはタイトルを、本体がリソースストアにあるコミット済みの `session_metadata` ドメイン
 * レコードに保持する。そのため `custom_title` レコードを探す従来の走査では何も見つからず、空のタイトルを
 * 報告してしまう。
 *
 * トランスクリプトが Managed でなければ `undefined` を返し、呼び出し元は従来の読み取り処理にフォールバックする。
 * 一度も名前変更されていない Managed セッション（本当にカスタムタイトルが無い）には `{}` を返す。
 * 表示は寛容に保つ: 本体が読めない場合は、セッション一覧に例外を投げ込むのではなく `{}` を返す。
 *
 * 通常のレイアウトでは先頭/末尾のウィンドウを使う。スナップショットのレイアウトでは、コミット済みの末尾全体と
 * マニフェストのアンカーを読む。
 */
export function readManagedSessionTitleInfoSync(
  filePath: string,
  runtimeBaseDir: string,
  scratchBuffer?: Buffer,
): { title?: string; source?: 'auto' | 'manual' } | undefined {
  const found = readManagedDomainBodySync(
    filePath,
    runtimeBaseDir,
    MANAGED_METADATA_MARKER,
    scratchBuffer,
  );
  if (found === undefined) return undefined;
  const body = found.body as
    | { title?: unknown; titleSource?: unknown }
    | undefined;
  if (typeof body?.title !== 'string' || body.title.length === 0) return {};
  const source =
    body.titleSource === 'auto' || body.titleSource === 'manual'
      ? body.titleSource
      : undefined;
  return { title: body.title, source };
}

/**
 * The source a Managed session was created from, read the same way as its
 * title: the record lives in a committed `session_source` domain body, so the
 * legacy scan for a `session_source` line finds nothing.
 *
 * Returns `undefined` when the transcript is not Managed, so the caller falls
 * back to the legacy reader, and `{}` for a Managed session with no source.
 *
 * 日本語
 * Managed セッションの作成元（ソース）。タイトルと同じ方法で読む: そのレコードはコミット済みの
 * `session_source` ドメイン本体にあるので、`session_source` 行を探す従来の走査では何も見つからない。
 *
 * トランスクリプトが Managed でなければ `undefined` を返して呼び出し元を従来の読み取り処理に
 * フォールバックさせ、ソースの無い Managed セッションには `{}` を返す。
 */
export function readManagedSessionSourceSync(
  filePath: string,
  runtimeBaseDir: string,
  scratchBuffer?: Buffer,
): { sourceType?: string; sourceId?: string } | undefined {
  const found = readManagedDomainBodySync(
    filePath,
    runtimeBaseDir,
    MANAGED_SOURCE_MARKER,
    scratchBuffer,
  );
  if (found === undefined) return undefined;
  const payload = (
    found.body as
      | {
          record?: {
            systemPayload?: { sourceType?: unknown; sourceId?: unknown };
          };
        }
      | undefined
  )?.record?.systemPayload;
  if (
    typeof payload?.sourceType !== 'string' ||
    payload.sourceType.length === 0
  )
    return {};
  return {
    sourceType: payload.sourceType,
    ...(typeof payload.sourceId === 'string'
      ? { sourceId: payload.sourceId }
      : {}),
  };
}

/**
 * Locates the newest committed record for a domain marker and reads its body.
 *
 * `undefined` means the transcript carries no Managed header, which is how the
 * callers tell "not Managed, use the legacy reader" apart from "Managed with
 * nothing to report" (`{}`). Display stays tolerant: an unreadable body is the
 * latter rather than a throw into the session list.
 *
 * Ordinary layouts use head/tail windows. Snapshot layouts scan the complete
 * committed physical tail before falling back to the manifest anchor.
 *
 * 日本語
 * ドメインのマーカーに対応する最新のコミット済みレコードを見つけ、その本体を読む。
 *
 * `undefined` はトランスクリプトが Managed ヘッダーを持たないことを意味する。呼び出し元はこれによって
 * 「Managed ではないので従来の読み取り処理を使う」と「Managed だが報告するものが無い」（`{}`）を区別する。
 * 表示は寛容に保つ: 本体が読めない場合は、セッション一覧への例外ではなく後者として扱う。
 *
 * 通常のレイアウトは先頭/末尾のウィンドウを使う。スナップショットのレイアウトは、マニフェストのアンカーに
 * フォールバックする前に、コミット済みの物理的な末尾全体を走査する。
 * 【補足】処理の流れ:
 * 1. 先頭 64KB から Managed ヘッダーレコードを探し、ローカルジャーナルのヘッダーも確認する。
 * 2. ジャーナルが 'managed-session/2'（スナップショット形式）なら、スナップショットから本体を読む。
 * 3. ヘッダーに記録された sessionId からリソースのルートディレクトリを決める（ファイル名は信用しない）。
 * 4. 末尾ウィンドウ（無ければ先頭）から最新のコミット済みドメイン行を探し、recordRef（kind / resourceId /
 *    byteLength / digest）を取り出す。
 * 5. リソースファイルを読み、サイズと SHA-256 ダイジェストが一致した場合のみ JSON として返す
 *    （改ざん・書きかけのファイルを検出）。
 * いずれかで例外が出たら `{}` を返す。
 */
function readManagedDomainBodySync(
  filePath: string,
  runtimeBaseDir: string,
  marker: string,
  scratchBuffer?: Buffer,
): { body?: unknown } | undefined {
  let fd: number | undefined;
  try {
    const fileSize = fs.statSync(filePath).size;
    if (fileSize === 0) return undefined;
    fd = openSyncNoFollow(filePath);

    const buffer =
      scratchBuffer && scratchBuffer.length >= LITE_READ_BUF_SIZE
        ? scratchBuffer
        : Buffer.alloc(LITE_READ_BUF_SIZE);

    const headLength = Math.min(fileSize, LITE_READ_BUF_SIZE);
    const headBytes = fs.readSync(fd, buffer, 0, headLength, 0);
    const headText = buffer.toString('utf-8', 0, headBytes);
    // Classify the way the header gates do: a parsed header record, not raw
    // marker text a glued legacy line may carry.
    // ヘッダーによるゲートと同じ方法で分類する: 連結された従来形式の行が持ち得る生のマーカー文字列ではなく、
    // パースできたヘッダーレコードで判断する。
    const header = findManagedHeaderRecord(headText, filePath) as
      | { managedSession?: { sessionKey?: { sessionId?: unknown } } }
      | undefined;
    let localHeader;
    try {
      localHeader = readLocalJournalHeader(filePath);
    } catch {
      if (header === undefined) return undefined;
    }
    if (localHeader?.minimumReader === 'managed-session/2') {
      const snapshotBody = readLocalSnapshotDomainBody(
        readLocalJournalBytes(filePath),
        runtimeBaseDir,
        marker === MANAGED_METADATA_MARKER
          ? 'session_metadata'
          : 'session_source',
      );
      if (snapshotBody !== undefined) return snapshotBody;
    }
    if (header === undefined) return undefined;

    /* The recorded identity, not the file name, decides where the resources
       live. */
    // リソースの置き場所を決めるのは、ファイル名ではなく記録された識別子である。
    const recordedId = header.managedSession?.sessionKey?.sessionId;
    if (typeof recordedId !== 'string' || recordedId.length === 0) return {};
    const resourceRoot = managedSessionResourceRoot(runtimeBaseDir, recordedId);

    let line = undefined as string | undefined;
    const tailLength = Math.min(fileSize, LITE_READ_BUF_SIZE);
    const tailOffset = fileSize - tailLength;
    if (tailOffset > 0) {
      const tailBytes = fs.readSync(fd, buffer, 0, tailLength, tailOffset);
      const tailText = buffer.toString('utf-8', 0, tailBytes);
      line = lastCommittedDomainLine(
        tailText.slice(tailText.indexOf('\n') + 1),
        marker,
      );
    }
    line ??= lastCommittedDomainLine(headText, marker);
    if (line === undefined) return {};

    const record = JSON.parse(line) as {
      managedSession?: {
        payload?: {
          recordRef?: {
            kind?: unknown;
            resourceId?: unknown;
            byteLength?: unknown;
            digest?: unknown;
          };
        };
      };
    };
    const ref = record.managedSession?.payload?.recordRef;
    if (typeof ref?.kind !== 'string' || typeof ref.resourceId !== 'string') {
      return {};
    }
    if (
      !isSinglePathSegment(ref.kind) ||
      !isSinglePathSegment(ref.resourceId)
    ) {
      return {};
    }
    const bytes = fs.readFileSync(
      path.join(resourceRoot, ref.kind, ref.resourceId),
    );
    if (
      bytes.byteLength !== ref.byteLength ||
      createHash('sha256').update(bytes).digest('hex') !== ref.digest
    ) {
      return {};
    }
    return { body: JSON.parse(bytes.toString('utf8')) as unknown };
  } catch {
    return {};
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        /* best-effort （ベストエフォート: クローズ失敗は無視する） */
      }
    }
  }
}
