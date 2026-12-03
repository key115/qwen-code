/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import type { Stats } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { decodeTranscriptLine, type DecodedTranscriptLine } from './entry-codec.js';
import {
  ResumeReadError,
  type ResumeReadAttempt,
} from './resume-read-budget.js';

// 【補足】このファイルの役割: トランスクリプト JSONL ファイルをバイト単位で読み、改行（0x0a）で行に分割して
// entry-codec.ts の decodeTranscriptLine() でデコードする低レベルのスキャナー。
// - scanTranscriptBuffer(): メモリ上の Buffer をまとめて行分解する（ファイルを開き直さない）
// - EntryScanner.scan(): ファイル全体／メタデータのみ／compact 以降の末尾のみ／範囲指定 の 4 つの読み方（ScanProfile）
// - EntryScanner.consume(): resume 用。行ごとに visitor コールバックへ渡し、予算（ResumeReadAttempt）で監視しながら読む
// TranscriptFileSnapshot 型もここで定義され、snapshot.ts や store.ts 等で使われる。
// 主な呼び出し元: resume-reader.ts、store.ts、session-catalog.ts、repository.ts【推測】。

// 【補足】1 回の read で読むチャンクサイズ（64KiB）と、「巨大エントリ」として診断に記録する閾値（2MiB）。
const DEFAULT_CHUNK_BYTES = 64 * 1024;
const LARGE_ENTRY_DIAGNOSTIC_BYTES = 2 * 1024 * 1024;
/**
 * Byte threshold past which pre-compact history is dropped: the scanner takes
 * the compact-tail read path and {@link applyTranscriptCompatibility} prunes
 * messages before the latest non-preserved compact boundary. Both layers must
 * agree, so this is the single source of truth.
 *
 * 日本語
 * compact より前の履歴を捨てるかどうかを決めるバイト数の閾値。これを超えると、スキャナーは
 * compact-tail の読み取り経路を使い、{@link applyTranscriptCompatibility} は「最新の preserved でない
 * compact 境界」より前のメッセージを刈り取る。両方のレイヤーの判断を一致させる必要があるので、
 * この定数を唯一の基準（single source of truth）とする。
 */
export const COMPACT_TAIL_THRESHOLD_BYTES = 5 * 1024 * 1024;
// 【補足】行の先頭から何バイトまで見て "type" フィールドを探すか（4KiB）。Writer は type を先頭付近に書くので、
// 本文全体をデコードせずに種類だけ判定できる。
const ENTRY_TYPE_PREFIX_BYTES = 4 * 1024;
// 【補足】compact 境界より前にあっても resume に必要なメタデータの種類（タイトル、モード、作業ディレクトリ等）。
// 末尾だけを読む場合でも、これらは前半から拾い上げて保持する。
const PRE_COMPACT_METADATA_TYPES = new Set([
  'summary',
  'custom-title',
  'ai-title',
  'last-prompt',
  'tag',
  'workspace-directories',
  'runtime-config',
  'mode',
  'active-leaf',
  'relocated',
  'worktree-state',
]);

// 【補足】scan() の読み方。判別可能なユニオン型（discriminated union）で、kind の値によって
// 他のフィールドの有無が決まる（Java ならサブクラスで表すような構造を型だけで表現している）。
// full=全行 / metadata=PRE_COMPACT_METADATA_TYPES の行だけ / compact-tail=最新 compact 以降 + 前半メタデータ /
// range=指定バイト範囲だけ
export type ScanProfile =
  | { readonly kind: 'full' }
  | { readonly kind: 'metadata' }
  | { readonly kind: 'compact-tail' }
  | {
      readonly kind: 'range';
      readonly startOffset: number;
      readonly endOffset?: number;
    };

export interface ScannedTranscriptLine {
  readonly order: number;
  readonly byteOffset: number;
  readonly byteLength: number;
  readonly line: number;
  readonly decoded: DecodedTranscriptLine;
}

export interface TranscriptScanDiagnostic {
  readonly kind: 'large-entry';
  readonly byteOffset: number;
  readonly byteLength: number;
  readonly line: number;
}

// 【補足】ファイルのある時点の版を識別する情報（比較は snapshot.ts）。changedTimeMs は省略可能（?）。
export interface TranscriptFileSnapshot {
  readonly device: number;
  readonly inode: number;
  readonly size: number;
  readonly modifiedTimeMs: number;
  readonly changedTimeMs?: number;
}

export interface TranscriptScanResult {
  readonly filePath: string;
  readonly snapshot: TranscriptFileSnapshot;
  readonly startOffset: number;
  readonly endOffset: number;
  readonly lines: readonly ScannedTranscriptLine[];
  readonly diagnostics: readonly TranscriptScanDiagnostic[];
  readonly bytesRead: number;
}

export interface EntryScannerOptions {
  readonly chunkBytes?: number;
}

/** Decodes an already ordered transcript snapshot without reopening its file. （既に順序の確定したトランスクリプトの内容（Buffer）を、ファイルを開き直さずにデコードする。） */
// 【補足】Buffer を 1 バイトずつ見て改行で区切り、空行以外をデコードして lines に積む。
// ファイル先頭の UTF-8 BOM（EF BB BF）は取り除く。返すスナップショットは device/inode/mtime が 0 のダミー。
export function scanTranscriptBuffer(
  filePath: string,
  buffer: Buffer,
): TranscriptScanResult {
  const lines: ScannedTranscriptLine[] = [];
  const diagnostics: TranscriptScanDiagnostic[] = [];
  let lineStartOffset = 0;
  let lineNumber = 1;

  const emitLine = (lineEndOffset: number) => {
    const lineBuffer = buffer.subarray(lineStartOffset, lineEndOffset);
    const byteLength = lineEndOffset - lineStartOffset;
    if (!isBlankLine(lineBuffer)) {
      const decodeBuffer =
        lineStartOffset === 0 && hasUtf8Bom(lineBuffer)
          ? lineBuffer.subarray(3)
          : lineBuffer;
      lines.push({
        order: lines.length,
        byteOffset: lineStartOffset,
        byteLength,
        line: lineNumber,
        decoded: decodeTranscriptLine(decodeBuffer),
      });
      if (byteLength > LARGE_ENTRY_DIAGNOSTIC_BYTES) {
        diagnostics.push({
          kind: 'large-entry',
          byteOffset: lineStartOffset,
          byteLength,
          line: lineNumber,
        });
      }
    }
  };

  for (let offset = 0; offset < buffer.length; offset++) {
    if (buffer[offset] !== 0x0a) {
      continue;
    }
    emitLine(offset);
    lineStartOffset = offset + 1;
    lineNumber++;
  }
  if (lineStartOffset < buffer.length) {
    emitLine(buffer.length);
  }

  return {
    filePath,
    snapshot: {
      device: 0,
      inode: 0,
      size: buffer.length,
      modifiedTimeMs: 0,
    },
    startOffset: 0,
    endOffset: buffer.length,
    lines,
    diagnostics,
    bytesRead: buffer.length,
  };
}

// 【補足】行の先頭部分から判定した「この行を保持すべきか」の状態。
// undecided=まだ type が見つからない / candidate=保持する / irrelevant=読み捨てる
type CandidateDecision = 'undecided' | 'candidate' | 'irrelevant';

// 【補足】compact-tail 読み取りの計画: startOffset から後ろを読み、それより前からは metadataLines だけを使う。
interface CompactTailPlan {
  readonly startOffset: number;
  readonly metadataLines: readonly ScannedTranscriptLine[];
  readonly bytesRead: number;
}

/** Reads a stable byte range from one file descriptor and decodes JSONL lines. （1 つのファイルディスクリプタから、変化しないバイト範囲を読み取り JSONL の行をデコードする。） */
export class EntryScanner {
  private readonly chunkBytes: number;

  constructor(options: EntryScannerOptions = {}) {
    this.chunkBytes = options.chunkBytes ?? DEFAULT_CHUNK_BYTES;
    if (this.chunkBytes <= 0) {
      throw new RangeError('chunkBytes must be greater than zero');
    }
  }

  // 【補足】resume 用のストリーミング読み取り。行を溜め込まず 1 行ずつ visitor に渡す。
  // handle / snapshot を渡せば呼び出し側の fd とスナップショットを使い回す（渡さなければ自分で開閉する）。
  // オフセットやサイズが安全な整数範囲外・矛盾していれば 'unsafe'。戻り値は読み取りに使ったスナップショット。
  // visitor の第 2 引数 validatedNestedItems は、ここで既に数えた入れ子要素数（呼び出し側の二重計算を避ける）。
  async consume(
    filePath: string,
    visitor: (
      line: ScannedTranscriptLine,
      validatedNestedItems?: number,
    ) => void | Promise<void>,
    options: {
      attempt: ResumeReadAttempt;
      handle?: FileHandle;
      snapshot?: TranscriptFileSnapshot;
      startOffset?: number;
      endOffset?: number;
    },
  ): Promise<TranscriptFileSnapshot> {
    const { attempt } = options;
    attempt.check();
    const handle = options.handle ?? (await fs.open(filePath, 'r'));
    try {
      attempt.check();
      const snapshot = options.snapshot ?? toSnapshot(await handle.stat());
      attempt.check();
      const startOffset = options.startOffset ?? 0;
      const endOffset = options.endOffset ?? snapshot.size;
      if (
        !Number.isSafeInteger(snapshot.size) ||
        snapshot.size < 0 ||
        !Number.isSafeInteger(startOffset) ||
        startOffset < 0 ||
        !Number.isSafeInteger(endOffset) ||
        endOffset < startOffset ||
        endOffset > snapshot.size
      ) {
        throw new ResumeReadError('unsafe');
      }
      await this.scanLines(handle, startOffset, endOffset, visitor, false, attempt);
      attempt.check();
      return snapshot;
    } finally {
      if (!options.handle) await handle.close();
    }
  }

  // 【補足】結果を TranscriptScanResult にまとめて返す読み取り。compact-tail 指定かつファイルが閾値超えなら、
  // まず findCompactTailPlan() で軽く全体を流し読みして境界を探し、見つかれば境界以降だけを本格的にデコードして
  // 前半のメタデータと結合する。計画が立たなければ（安全でない場合も含め）通常の全体読みにフォールバックする。
  async scan(
    filePath: string,
    profile: ScanProfile = { kind: 'full' },
  ): Promise<TranscriptScanResult> {
    const handle = await fs.open(filePath, 'r');
    try {
      const stat = await handle.stat();
      if (
        profile.kind === 'compact-tail' &&
        stat.size > COMPACT_TAIL_THRESHOLD_BYTES
      ) {
        const plan = await this.findCompactTailPlan(handle, stat);
        if (plan) {
          const tail = await this.scanHandle(filePath, handle, stat, {
            kind: 'range',
            startOffset: plan.startOffset,
          });
          return mergeCompactTailScan(filePath, stat, plan, tail);
        }
      }
      return await this.scanHandle(filePath, handle, stat, profile);
    } finally {
      await handle.close();
    }
  }

  /**
   * Locates the latest compact boundary without decoding stale message bodies.
   * Writer-produced entries expose `type` near the start of each record. If a
   * historical record violates that invariant, the optimization is abandoned
   * and the caller performs a full scan so persisted protocol semantics win.
   *
   * 日本語
   * 古いメッセージ本文をデコードせずに、最新の compact 境界の位置を見つける。
   * Writer が書いたエントリは各レコードの先頭付近に `type` を持つ。過去のレコードがこの前提を破っていたら、
   * この最適化はあきらめ、呼び出し側が全体を読み直す。保存済みプロトコルの意味を優先するため。
   * 【補足】仕組み:
   * 1. 各行の先頭 4KiB までを溜めて "type" を正規表現で探す（classifyCandidatePrefix）
   * 2. system またはメタデータ系なら candidate として行全体を保持、それ以外は irrelevant として読み捨てる
   * 3. 4KiB 以内に type が見つからない行があれば fastPathSafe=false（最後に undefined を返して全体読みへ）
   * 4. preserved でない compact_boundary を見つけたら、その位置とそれまでのメタデータで計画を作る。
   *    requiresActiveLeafCommit=true の境界は、対応する active-leaf（explicit=false で同じ境界 UUID）が後に現れて
   *    初めて確定（pendingCommit → latestPlan）。確定前に終われば採用しない
   * 5. active-leaf はセッションごとに最新の 1 件だけ保持する
   */
  private async findCompactTailPlan(
    handle: FileHandle,
    stat: Stats,
  ): Promise<CompactTailPlan | undefined> {
    const buffer = Buffer.allocUnsafe(this.chunkBytes);
    const metadataLines: ScannedTranscriptLine[] = [];
    const activeLeafMetadataBySession = new Map<
      string,
      ScannedTranscriptLine
    >();
    let latestPlan: CompactTailPlan | undefined;
    let pendingCommit:
      | { readonly boundaryUuid: string; readonly plan: CompactTailPlan }
      | undefined;
    let fastPathSafe = true;
    let lineSegments: Buffer[] = [];
    let retainedBytes = 0;
    let lineBytes = 0;
    let lineStartOffset = 0;
    let lineNumber = 1;
    let decision: CandidateDecision = 'undecided';
    let position = 0;

    const retainSegment = (source: Buffer, start: number, end: number) => {
      if (end <= start || decision === 'irrelevant') {
        return;
      }
      if (decision === 'candidate') {
        const segment = Buffer.from(source.subarray(start, end));
        lineSegments.push(segment);
        retainedBytes += segment.length;
        return;
      }

      const remainingPrefix = ENTRY_TYPE_PREFIX_BYTES - retainedBytes;
      const prefixEnd = Math.min(end, start + Math.max(remainingPrefix, 0));
      if (prefixEnd > start) {
        const segment = Buffer.from(source.subarray(start, prefixEnd));
        lineSegments.push(segment);
        retainedBytes += segment.length;
      }
      decision = classifyCandidatePrefix(
        joinSegments(lineSegments, retainedBytes),
      );
      if (decision === 'candidate' && prefixEnd < end) {
        const segment = Buffer.from(source.subarray(prefixEnd, end));
        lineSegments.push(segment);
        retainedBytes += segment.length;
      } else if (decision === 'irrelevant') {
        lineSegments = [];
        retainedBytes = 0;
      } else if (retainedBytes >= ENTRY_TYPE_PREFIX_BYTES) {
        fastPathSafe = false;
        decision = 'irrelevant';
        lineSegments = [];
        retainedBytes = 0;
      }
    };

    const emitLine = () => {
      if (decision === 'irrelevant') {
        return;
      }
      const lineBuffer = joinSegments(lineSegments, retainedBytes);
      if (isBlankLine(lineBuffer)) {
        return;
      }
      const decodeBuffer =
        lineStartOffset === 0 && hasUtf8Bom(lineBuffer)
          ? lineBuffer.subarray(3)
          : lineBuffer;
      const decoded = decodeTranscriptLine(decodeBuffer);
      if (decoded.kind !== 'entry') {
        return;
      }
      const scanned: ScannedTranscriptLine = {
        order: metadataLines.length + activeLeafMetadataBySession.size,
        byteOffset: lineStartOffset,
        byteLength: lineBytes,
        line: lineNumber,
        decoded,
      };
      if (decoded.entry.type === 'active-leaf') {
        activeLeafMetadataBySession.set(decoded.entry.sessionId, scanned);
        if (
          pendingCommit &&
          decoded.entry.explicit === false &&
          decoded.entry.compactBoundaryUuid === pendingCommit.boundaryUuid
        ) {
          latestPlan = pendingCommit.plan;
          pendingCommit = undefined;
        }
        return;
      }
      if (PRE_COMPACT_METADATA_TYPES.has(decoded.entry.type)) {
        metadataLines.push(scanned);
        return;
      }
      if (
        decoded.entry.type === 'system' &&
        decoded.entry.subtype === 'compact_boundary' &&
        !decoded.entry.compactMetadata?.preservedSegment
      ) {
        const plan = {
          startOffset: lineStartOffset,
          metadataLines: snapshotPreCompactMetadata(
            metadataLines,
            activeLeafMetadataBySession,
          ),
          bytesRead: stat.size,
        };
        if (decoded.entry.requiresActiveLeafCommit === true) {
          pendingCommit = { boundaryUuid: decoded.entry.uuid, plan };
        } else {
          latestPlan = plan;
          pendingCommit = undefined;
        }
      }
    };

    const resetLine = (nextOffset: number) => {
      lineSegments = [];
      retainedBytes = 0;
      lineBytes = 0;
      lineStartOffset = nextOffset;
      lineNumber++;
      decision = 'undecided';
    };

    while (position < stat.size) {
      const requested = Math.min(buffer.length, stat.size - position);
      const { bytesRead } = await handle.read(buffer, 0, requested, position);
      if (bytesRead === 0) {
        break;
      }
      let segmentStart = 0;
      for (let index = 0; index < bytesRead; index++) {
        if (buffer[index] !== 0x0a) {
          continue;
        }
        retainSegment(buffer, segmentStart, index);
        lineBytes += index - segmentStart;
        emitLine();
        resetLine(position + index + 1);
        segmentStart = index + 1;
      }
      retainSegment(buffer, segmentStart, bytesRead);
      lineBytes += bytesRead - segmentStart;
      position += bytesRead;
    }

    if (lineBytes > 0) {
      emitLine();
    }
    return fastPathSafe ? latestPlan : undefined;
  }

  // 【補足】開いた fd から profile に従って行を集め、TranscriptScanResult を作る。2MiB 超の行は診断に記録する。
  private async scanHandle(
    filePath: string,
    handle: FileHandle,
    stat: Stats,
    profile: ScanProfile,
  ): Promise<TranscriptScanResult> {
    const startOffset = profile.kind === 'range' ? profile.startOffset : 0;
    const requestedEnd =
      profile.kind === 'range' ? (profile.endOffset ?? stat.size) : stat.size;
    if (startOffset < 0 || startOffset > stat.size) {
      throw new RangeError('scan startOffset is outside the file snapshot');
    }
    const endOffset = Math.min(Math.max(requestedEnd, startOffset), stat.size);
    const lines: ScannedTranscriptLine[] = [];
    const diagnostics: TranscriptScanDiagnostic[] = [];
    const bytesRead = await this.scanLines(
      handle,
      startOffset,
      endOffset,
      (line) => {
        lines.push(line);
        if (line.byteLength > LARGE_ENTRY_DIAGNOSTIC_BYTES) {
          diagnostics.push({
            kind: 'large-entry',
            byteOffset: line.byteOffset,
            byteLength: line.byteLength,
            line: line.line,
          });
        }
      },
      profile.kind === 'metadata',
    );
    return {
      filePath,
      snapshot: toSnapshot(stat),
      startOffset,
      endOffset,
      lines,
      diagnostics,
      bytesRead,
    };
  }

  /** 收集读取和逐条释放共用字节内核；仅恢复租约启用预算、取消和让出检查。 （「まとめて収集する読み取り（scan）」と「1 行ずつ渡して手放す読み取り（consume）」が共有するバイト処理の中核。予算・キャンセル・イベントループへの譲渡のチェックは、resume のリース（attempt）がある場合だけ有効になる。） */
  // 【補足】処理の流れ:
  // 1. チャンク単位で handle.read() し、Buffer.indexOf(0x0a) で改行を探す
  // 2. 改行までのバイトを retainSegment() で行バッファ（segments）にコピーし、改行で emitLine() してデコード → visitor 呼び出し
  // 3. metadata=true なら先頭の "type" を見て不要な行はコピー自体を止める（メモリと時間の節約）
  // 4. attempt があれば 256 行ごと・チャンクごとに yieldToEventLoop() + check() でキャンセル/期限を確認
  // 5. 期待範囲の途中で bytesRead=0（ファイルが縮んだ）なら 'snapshot' エラー
  // 戻り値は実際に読んだバイト数。
  // 注意: lineNumber は範囲の先頭から 1 で数え始めるため、range 読みでは「ファイル全体の行番号」にならない。
  private async scanLines(
    handle: FileHandle,
    startOffset: number,
    endOffset: number,
    visitor: (
      line: ScannedTranscriptLine,
      validatedNestedItems?: number,
    ) => void | Promise<void>,
    metadata: boolean,
    attempt?: ResumeReadAttempt,
  ): Promise<number> {
    if (startOffset === endOffset) return 0;
    const buffer = Buffer.allocUnsafe(
      attempt
        ? Math.min(this.chunkBytes, DEFAULT_CHUNK_BYTES, endOffset - startOffset)
        : this.chunkBytes,
    );
    const segments: Buffer[] = [];
    let scratch: Buffer | undefined;
    let segmentUsed = 0;
    let lineBytes = 0;
    let lineStartOffset = startOffset;
    let lineNumber = 1;
    let order = 0;
    let position = startOffset;
    let processedLines = 0;
    let metadataDecision: CandidateDecision = 'undecided';

    const retainSegment = (start: number, end: number) => {
      if (end <= start || metadataDecision === 'irrelevant') return;
      attempt?.checkLineBytes(lineBytes + end - start);
      let cursor = start;
      while (cursor < end) {
        let segment: Buffer | undefined = segments[segments.length - 1];
        if (!segment || segmentUsed === segment.length) {
          // 合并短读、复用首段；对象数量由行字节量而非 read 次数决定。
          // 短い読み取りを結合し、先頭セグメントは使い回す。確保する Buffer の数は read の回数ではなく
          // 行のバイト数で決まるようにする。
          // 【補足】scratch は先頭セグメント用に一度確保した Buffer で、次の行でも再利用される。
          segment = segments.length === 0 ? scratch : undefined;
          if (!segment) {
            segment = Buffer.allocUnsafe(
              Math.min(
                DEFAULT_CHUNK_BYTES,
                (attempt?.limits.maxLineBytes ?? Infinity) -
                  lineBytes - (cursor - start),
              ),
            );
            if (segments.length === 0) scratch = segment;
          }
          segments.push(segment);
          segmentUsed = 0;
        }
        const length = Math.min(end - cursor, segment.length - segmentUsed);
        buffer.copy(segment, segmentUsed, cursor, cursor + length);
        cursor += length;
        segmentUsed += length;
      }
      lineBytes += end - start;
      if (metadata && metadataDecision === 'undecided') {
        const prefix = segments[0]
          .subarray(0, Math.min(lineBytes, ENTRY_TYPE_PREFIX_BYTES))
          .toString('utf8');
        // 只优化顶层首字段为 type 的标准记录；其他字段顺序交给完整 codec，
        // 避免把嵌套对象中的 type 当成记录类型而漏读历史元数据。
        // 最適化するのは、トップレベルの最初のフィールドが type である標準的なレコードだけ。
        // それ以外のフィールド順は完全なコーデック（codec）に任せる。入れ子オブジェクト内の type を
        // レコード種別と誤認して、過去のメタデータを読み漏らすのを防ぐため。
        // 【補足】先頭 4KiB で判定できない場合は安全側（candidate＝保持してフルデコード）に倒す。
        const match = /^\s*\{\s*"type"\s*:\s*"([^"\\]+)"/.exec(prefix);
        if (match) {
          metadataDecision = PRE_COMPACT_METADATA_TYPES.has(match[1])
            ? 'candidate'
            : 'irrelevant';
        } else if (lineBytes >= ENTRY_TYPE_PREFIX_BYTES) {
          metadataDecision = 'candidate';
        }
        if (metadataDecision === 'irrelevant') {
          segments.length = 0;
          segmentUsed = 0;
          lineBytes = 0;
        }
      }
    };

    const emitLine = (): void | Promise<void> => {
      if (metadataDecision === 'irrelevant') {
        metadataDecision = 'undecided';
        return;
      }
      attempt?.checkLineBytes(lineBytes);
      if (segments.length > 0) {
        const last = segments.length - 1;
        segments[last] = segments[last].subarray(0, segmentUsed);
      }
      const lineBuffer = joinSegments(segments, lineBytes);
      segments.length = 0;
      segmentUsed = 0;
      const byteLength = lineBytes;
      lineBytes = 0;
      metadataDecision = 'undecided';
      if (isBlankLine(lineBuffer)) return;
      const decodeBuffer =
        lineStartOffset === 0 && hasUtf8Bom(lineBuffer)
          ? lineBuffer.subarray(3)
          : lineBuffer;
      const decoded = decodeTranscriptLine(decodeBuffer);
      let validatedNestedItems: number | undefined;
      if (attempt) {
        if (decoded.kind === 'entry')
          validatedNestedItems = attempt.validateValue(decoded.entry);
        else if (decoded.kind !== 'malformed')
          attempt.validateValue(decoded.value);
        attempt.check();
      }
      if (
        metadata &&
        (decoded.kind !== 'entry' ||
          !PRE_COMPACT_METADATA_TYPES.has(decoded.entry.type))
      ) {
        return;
      }
      return visitor(
        {
          order: order++,
          byteOffset: lineStartOffset,
          byteLength,
          line: lineNumber,
          decoded,
        },
        validatedNestedItems,
      );
    };

    while (position < endOffset) {
      attempt?.check();
      const requested = Math.min(buffer.length, endOffset - position);
      const { bytesRead } = await handle.read(buffer, 0, requested, position);
      attempt?.addReadBytes(bytesRead);
      if (bytesRead === 0) {
        if (attempt) throw new ResumeReadError('snapshot');
        break;
      }
      if (bytesRead > requested) throw new ResumeReadError('unsafe');
      let segmentStart = 0;
      const readable = buffer.subarray(0, bytesRead);
      // 在原生 Buffer 中定位换行，只访问本次实际读到的字节。
      // ネイティブ実装の Buffer.indexOf で改行を探し、今回実際に読めたバイトだけを対象にする。
      // 【補足】JS ループで 1 バイトずつ見るより高速。buffer は再利用しているので、bytesRead 以降には前回の残骸がある。
      for (
        let index = readable.indexOf(0x0a);
        index >= 0;
        index = readable.indexOf(0x0a, index + 1)
      ) {
        retainSegment(segmentStart, index);
        const pending = emitLine();
        if (pending) await pending;
        attempt?.check();
        lineNumber++;
        lineStartOffset = position + index + 1;
        segmentStart = index + 1;
        if (attempt && ++processedLines % 256 === 0) {
          await yieldToEventLoop();
          attempt.check();
        }
      }
      retainSegment(segmentStart, bytesRead);
      position += bytesRead;
      if (attempt) {
        await yieldToEventLoop();
        attempt.check();
      }
    }
    if (lineBytes > 0) {
      const pending = emitLine();
      if (pending) await pending;
    }
    attempt?.check();
    return position - startOffset;
  }
}

// 【補足】ここまでに集めたメタデータ行とセッションごとの最新 active-leaf を、ファイル内の位置順に並べたコピーを作る。
function snapshotPreCompactMetadata(
  metadataLines: readonly ScannedTranscriptLine[],
  activeLeafMetadataBySession: ReadonlyMap<string, ScannedTranscriptLine>,
): ScannedTranscriptLine[] {
  return [...metadataLines, ...activeLeafMetadataBySession.values()].sort(
    (left, right) => left.byteOffset - right.byteOffset,
  );
}

function joinSegments(segments: readonly Buffer[], totalBytes: number): Buffer {
  if (segments.length === 0) {
    return Buffer.alloc(0);
  }
  if (segments.length === 1) {
    return segments[0];
  }
  return Buffer.concat(segments, totalBytes);
}

function isBlankLine(buffer: Buffer): boolean {
  for (const byte of buffer) {
    if (byte !== 0x20 && byte !== 0x09 && byte !== 0x0d) {
      return false;
    }
  }
  return true;
}

function hasUtf8Bom(buffer: Buffer): boolean {
  return buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf;
}

// 【補足】findCompactTailPlan 用の判定。行の先頭部分から最初に見つかった "type" の値で、
// system（compact 境界の可能性）かメタデータ系なら candidate、それ以外は irrelevant、見つからなければ undecided。
function classifyCandidatePrefix(buffer: Buffer): CandidateDecision {
  const match = /"type"\s*:\s*"([^"]+)"/.exec(buffer.toString('utf8'));
  if (!match) {
    return 'undecided';
  }
  const type = match[1];
  return type === 'system' || PRE_COMPACT_METADATA_TYPES.has(type)
    ? 'candidate'
    : 'irrelevant';
}

// 【補足】前半のメタデータ行と末尾の走査結果を連結し、order を 0 から振り直して 1 つの結果にまとめる。
// startOffset=0 / endOffset=ファイルサイズとして、全体を読んだかのような形で返す。
function mergeCompactTailScan(
  filePath: string,
  stat: Stats,
  plan: CompactTailPlan,
  tail: TranscriptScanResult,
): TranscriptScanResult {
  const lines = [...plan.metadataLines, ...tail.lines].map((line, order) => ({
    ...line,
    order,
  }));
  const metadataDiagnostics: TranscriptScanDiagnostic[] = plan.metadataLines
    .filter((line) => line.byteLength > LARGE_ENTRY_DIAGNOSTIC_BYTES)
    .map((line) => ({
      kind: 'large-entry',
      byteOffset: line.byteOffset,
      byteLength: line.byteLength,
      line: line.line,
    }));
  return {
    filePath,
    snapshot: toSnapshot(stat),
    startOffset: 0,
    endOffset: stat.size,
    lines,
    diagnostics: [...metadataDiagnostics, ...tail.diagnostics],
    bytesRead: plan.bytesRead + tail.bytesRead,
  };
}

function toSnapshot(stat: Stats): TranscriptFileSnapshot {
  return {
    device: stat.dev,
    inode: stat.ino,
    size: stat.size,
    modifiedTimeMs: stat.mtimeMs,
    changedTimeMs: stat.ctimeMs,
  };
}
