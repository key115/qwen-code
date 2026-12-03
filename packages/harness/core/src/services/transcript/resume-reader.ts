/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  sameTranscriptSnapshot,
  matchesTranscriptSnapshot,
} from './snapshot.js';
import { runTranscriptSteps } from './cooperative.js';
import * as fs from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import type { Stats } from 'node:fs';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { isNodeError } from '../../utils/errors.js';
import { runLogger } from '../../utils/runLogger.js';
import { isTranscriptMessage } from '../../protocol/transcript/entry.js';
import {
  isCompactBoundary,
  isCommittedCompactBoundary,
  recordCompactCommit,
  type CompactCommit,
} from './compatibility.js';
import { buildTranscriptIndexSteps, type TranscriptIndex } from './index.js';
import { hasReplacementTarget } from './read-compatibility.js';
import {
  COMPACT_TAIL_THRESHOLD_BYTES,
  type EntryScanner,
  type ScannedTranscriptLine,
  type TranscriptFileSnapshot,
} from './scanner.js';
import {
  ResumeReadError,
  type ResumeReadAttempt,
} from './resume-read-budget.js';
import type {
  ResumeTranscriptReadOptions,
  ResumeTranscriptResult,
} from './repository.js';

// 【補足】このファイルの役割: セッション再開（resume）のためにトランスクリプト JSONL を「予算付き」で読み込み、
// TranscriptIndex（./index.ts）を組み立てて投影関数（project）に渡す。
// - readBoundedTranscriptIndex(): 全履歴を読み込む（全ブランチを見る必要がある利用者向け）
// - readBoundedTranscript(): 通常の resume 用。ファイルが大きければ、最新の確定済み compact 境界より後ろ（末尾）
//   と、その前にある必要なメタデータだけを読む「compact-tail」戦略でメモリを節約する
// 読み取りの前後でファイルのスナップショット（snapshot.ts）を照合し、途中で書き換えられていたら 'snapshot' エラーにする。
// 主な呼び出し元: store.ts / repository.ts の resume 読み取り、../worktree-discovery.ts【推測】。
// 予算・キャンセル管理は resume-read-budget.ts の ResumeReadAttempt に委ねる。

// 【補足】JSONL ファイル内の 1 レコードの物理位置。byteOffset/byteLength でファイル内の範囲、
// order はファイル全体での出現順（0 始まりの通し番号）、line は行番号。
interface Position {
  readonly byteOffset: number;
  readonly byteLength: number;
  readonly order: number;
  readonly line: number;
}

/** 全文件 UUID 去重只保留最后位置和会话，不保留已裁掉正文的图信息。 （ファイル全体のメッセージ UUID を重複排除し、最後に現れた位置とセッション ID だけを持つ。本文を捨てた部分の親子グラフ情報は保持しない。） */
interface MessageDescriptor extends Position {
  readonly sessionId: string;
}

/** 边界按物理记录保存；同 UUID 的不同版本可能具有不同提交状态。 （compact 境界は物理レコード単位で保存する。同じ UUID でも版ごとに確定（commit）状態が異なる場合があるため。） */
interface CompactDescriptor extends Position {
  readonly type: 'system';
  readonly uuid: string;
  readonly sessionId: string;
  readonly parentUuid: string | null;
  readonly preserved: boolean;
  readonly requiresActiveLeafCommit?: boolean;
}

interface ReplacementPosition extends Position {
  readonly targets: readonly string[];
}

// 【補足】1 回目の走査で集める「構造情報」（本文は持たず位置だけ）。
// - messages: UUID → 最後の位置とセッション ID
// - compacts: compact 境界（会話を要約して古い履歴を区切ったレコード）の一覧
// - metadata / latestMetadata: タイトル等のメタデータ位置。latestMetadata はキーごとに最後の 1 件だけ（後勝ち）
// - snapshots: file-history-snapshot（ファイル変更履歴）の位置。messageId をキーにする
// - replacements: content-replacement（過去メッセージの内容差し替え）の位置と対象 UUID
// - commits: compact が確定したかの記録（active-leaf レコードから）
// - marker: このセッションの現在の葉（最新メッセージ）UUID
// - mixedSession: 他セッションのメッセージが混在しているか（混在時は compact-tail を使わない）
interface Structure {
  readonly messages: Map<string, MessageDescriptor>;
  readonly compacts: CompactDescriptor[];
  readonly metadata: Position[];
  readonly latestMetadata: Map<string, Position>;
  readonly snapshots: Map<string, Position>;
  readonly replacements: ReplacementPosition[];
  readonly commits: Map<string, CompactCommit>;
  marker?: { readonly leafUuid: string | null };
  mixedSession: boolean;
}

type ProjectResume = (
  index: TranscriptIndex,
  messageUuids: readonly string[],
  retainedEntries: number,
) => Promise<ResumeTranscriptResult>;

/**
 * 默认单遍保留的源文件字节上限。超限只降级回两遍流式读取，不拒绝读取；
 * 解码后堆占用约为源字节的数倍，阈值保证超大文件不会比两遍路径更差。
 *
 * 日本語
 * 既定で「1 回の走査結果を保持して再利用する（single pass）」ときの元ファイルのバイト数上限。
 * 超えても読み取りを拒否はせず、2 回走査するストリーミング読み込みに切り替えるだけ。
 * デコード後のヒープ使用量は元のバイト数の数倍になるので、この閾値によって巨大ファイルでも
 * 2 回走査の経路よりメモリ面で悪くならないようにしている。
 */
const DEFAULT_SINGLE_PASS_RETENTION_CAP_BYTES = 256 * 1024 * 1024;

/** Full history boundary for consumers that must inspect every persisted branch. （保存されている全ブランチを調べる必要がある利用者向けの、全履歴読み込みの入口。） */
// 【補足】処理の流れ:
// 1. 予算カウンターをリセットし、ファイルを開く（存在しなければ null）
// 2. fd の stat からスナップショットを取り、サイズが保持上限を超えていれば 'unsafe'
// 3. scanner で全行を走査し、エントリ行ごとに保持量・構造量を予算に申告して lines に溜める
// 4. スナップショットを照合（途中で書き換わっていないか）→ TranscriptIndex を構築
// 5. 呼び出し側の project(index) で必要な形に変換し、最後にもう一度スナップショットを照合して返す
// yieldToEventLoop() は setImmediate を await して、長い処理の合間にイベントループへ制御を返す
// （他の I/O やタイマーが飢餓状態にならないようにするため）。
// <T> はジェネリクス（Java の <T> と同じ）。project の戻り値型がそのまま関数の戻り値型になる。
export async function readBoundedTranscriptIndex<T>(
  filePath: string,
  attempt: ResumeReadAttempt,
  scanner: EntryScanner,
  project: (index: TranscriptIndex) => Promise<T>,
): Promise<T | null> {
  attempt.check();
  attempt.resetRetained();
  attempt.resetStructure();
  let handle: FileHandle;
  try {
    handle = await fs.open(filePath, 'r');
  } catch (error) {
    if (isNodeError(error) && error.code === 'ENOENT') return null;
    throw error;
  }
  try {
    const snapshot = snapshotFromStat(await handle.stat());
    if (snapshot.size > attempt.limits.maxRetainedBytes)
      throw new ResumeReadError('unsafe');
    const lines: ScannedTranscriptLine[] = [];
    await scanner.consume(
      filePath,
      (line, validatedNestedItems) => {
        attempt.check();
        if (line.decoded.kind !== 'entry') return;
        const entry = line.decoded.entry;
        const nested = validatedNestedItems ?? attempt.validateValue(entry);
        attempt.retain(
          line.byteLength + 1,
          nested,
          !isTranscriptMessage(entry),
        );
        // Reserve the index, compatibility graph and projection containers.
        // 嵌套项数量已由 retain() 的 maxNestedItems 预算约束，不重复计入结构
        // 条目预算；结构条目只统计解码后的物理记录数，避免嵌套密集的历史在
        // 其余预算均满足时仍被双重计数拒绝。
        // インデックス、互換グラフ、投影用コンテナの分の容量をあらかじめ確保（予約）する。
        // 入れ子要素数は retain() の maxNestedItems 予算で既に制約しているので、構造エントリ予算には
        // 重ねて数えない。構造エントリはデコード後の物理レコード数だけを数える。こうしないと、
        // 入れ子の多い履歴が他の予算をすべて満たしているのに二重計上で拒否されてしまう。
        // 【補足】768 + nested * 24 はメモリ使用量の概算見積もり（バイト）。
        attempt.addStructure(768 + nested * 24, 1);
        lines.push(line);
      },
      { attempt, handle, snapshot },
    );
    await assertSnapshot(filePath, handle, snapshot);
    const index = await runTranscriptSteps(
      buildTranscriptIndexSteps({
        filePath,
        snapshot,
        startOffset: 0,
        endOffset: snapshot.size,
        lines,
        diagnostics: [],
        bytesRead: snapshot.size,
      }),
      attempt,
    );
    const result = await project(index);
    await yieldToEventLoop();
    attempt.check();
    await assertSnapshot(filePath, handle, snapshot);
    attempt.check();
    return result;
  } finally {
    await handle.close();
  }
}

/** Repository 的内部恢复读取；借用一个 descriptor 和一个 attempt，不结束租约。 （Repository 内部で使う resume 読み取り。1 つの fd と 1 つの attempt を借りて使うだけで、attempt のリース（利用権）は終了させない＝finish() は呼び出し側の責任。） */
// 【補足】compact-tail 戦略の全体像（2 段階）:
// 第 1 段階（構造収集）: 全行を走査し、本文は持たずに位置情報だけを Structure に集める（collectStructure）。
//   予算が全部 Infinity なら、ついでにエントリ行そのものも firstPassLines に保持して後で再利用する。
// 境界選択: selectSafeBoundary() で「末尾から読み始めてよい確定済み compact 境界」を選ぶ。
//   見つかれば start = その境界のバイト位置。見つからなければ start = 0（全文を読む）。
// 前置き（prefix）の決定: start より前にあっても必要なもの（メタデータ、末尾メッセージに紐づく
//   file-history-snapshot や content-replacement）の位置を prefix に集め、バイト位置順に並べる。
// 第 2 段階（本文読み込み）: prefix と start 以降の行だけを保持し（retain）、TranscriptIndex を構築して project に渡す。
//   1 回目の結果を再利用できない場合は、prefix の隣接レコードをまとめて読み、続けて start 以降を読む。
// 最後に、他セッションのメッセージが投影結果に混じっていないか、スナップショットが変わっていないかを確認する。
// historical（過去時点の閲覧）や resumeSessionAt（特定時点からの fork）の場合は境界を使わず全文を読む。
export async function readBoundedTranscript(
  filePath: string,
  options: ResumeTranscriptReadOptions,
  scanner: EntryScanner,
  project: ProjectResume,
  singlePassRetentionCapBytes: number = DEFAULT_SINGLE_PASS_RETENTION_CAP_BYTES,
): Promise<ResumeTranscriptResult | null> {
  const { attempt, sessionId } = options;
  attempt.check();
  attempt.resetRetained();
  attempt.resetStructure();
  let handle: FileHandle;
  try {
    handle = await fs.open(filePath, 'r');
  } catch (error) {
    if (isNodeError(error) && error.code === 'ENOENT') return null;
    throw error;
  }
  try {
    const snapshot = snapshotFromStat(await handle.stat());
    const historical =
      options.view === 'historical' || !!options.resumeSessionAt;
    // historical / fork 必须完整保留正文；超过保留预算属于容量超限（budget），
    // 不是不可信结构，不能报成 unsafe。
    // historical / fork では本文を完全に保持する必要がある。保持予算を超えるのは容量超過（budget）であって
    // 信頼できない構造ではないので、unsafe として報告してはいけない。
    if (historical && snapshot.size > attempt.limits.maxRetainedBytes)
      throw new ResumeReadError('budget');
    const structure: Structure = {
      messages: new Map(),
      compacts: [],
      metadata: [],
      latestMetadata: new Map(),
      snapshots: new Map(),
      replacements: [],
      commits: new Map(),
      mixedSession: false,
    };
    const diagnosticCounts = { malformed: 0, unknown: 0, 'invalid-shape': 0 };
    // 默认无预算读取复用第一遍解码结果，避免对同一文件第二遍全量读取与解码；
    // 显式传入任一有限预算的调用方保持两遍流式读取，内存峰值仍受预算约束。
    // 保留量超过内部上限时中途降级回两遍，超大文件内存画像不劣于两遍路径。
    // 既定の「予算なし」読み取りでは 1 回目のデコード結果を再利用し、同じファイルを 2 回目に全部読み直して
    // デコードし直すのを避ける。有限の予算を 1 つでも明示した呼び出し側は 2 回走査のストリーミング読み込みのままにし、
    // メモリのピークを予算で抑える。保持量が内部上限を超えたら途中で 2 回走査に切り替え、
    // 巨大ファイルでもメモリ特性が 2 回走査の経路より悪くならないようにする。
    let reuseFirstPass = Object.values(attempt.limits).every(
      (value) => value === Infinity,
    );
    let firstPassBytes = 0;
    const firstPassLines: ScannedTranscriptLine[] = [];
    await scanner.consume(
      filePath,
      (line) => {
        attempt.check();
        if (line.decoded.kind !== 'entry')
          diagnosticCounts[line.decoded.kind]++;
        collectStructure(structure, line, options);
        if (reuseFirstPass && line.decoded.kind === 'entry') {
          firstPassBytes += line.byteLength + 1;
          if (firstPassBytes > singlePassRetentionCapBytes) {
            reuseFirstPass = false;
            firstPassLines.length = 0;
          } else {
            firstPassLines.push(line);
          }
        }
      },
      { attempt, handle, snapshot },
    );
    await assertSnapshot(filePath, handle, snapshot);
    const boundary = historical
      ? undefined
      : selectSafeBoundary(structure, snapshot, sessionId, attempt);
    const startOffset = boundary?.byteOffset;
    if (
      startOffset === undefined &&
      snapshot.size > attempt.limits.maxRetainedBytes
    ) {
      throw new ResumeReadError('unsafe');
    }

    // 全文件 UUID 的 Map 初次插入顺序与旧 index 保持一致，不使用局部索引的 keys。
    // ファイル全体の UUID を持つ Map の最初の挿入順は、従来のインデックスと同じ順序になる。
    // 部分範囲だけで作ったインデックスのキーは使わない。
    // 【補足】JS の Map は挿入順を保持する（Java の LinkedHashMap に近い）。messageUuids は project() に渡され、
    // 末尾だけ読んだ場合でも「ファイル全体に存在する UUID」として重複判定等に使われる【推測】。
    attempt.addStructure(16 * structure.messages.size, structure.messages.size);
    const messageUuids = Array.from(structure.messages.keys());
    const selectedUuids = new Set<string>();
    const start = startOffset ?? 0;
    for (const [uuid, message] of structure.messages) {
      attempt.check();
      if (start > 0 && message.byteOffset >= start) {
        attempt.addStructure(32);
        selectedUuids.add(uuid);
      }
    }
    const prefix: Position[] = [];
    const addPrefix = (position: Position) => {
      attempt.addStructure(32);
      prefix.push(position);
    };
    if (start > 0) {
      for (const position of structure.metadata) {
        attempt.check();
        if (position.byteOffset < start) addPrefix(position);
      }
      for (const position of structure.latestMetadata.values()) {
        attempt.check();
        if (position.byteOffset < start) addPrefix(position);
      }
      for (const [uuid, position] of structure.snapshots) {
        attempt.check();
        if (selectedUuids.has(uuid) && position.byteOffset < start)
          addPrefix(position);
      }
      for (const position of structure.replacements) {
        attempt.check();
        if (
          position.byteOffset < start &&
          position.targets.some((uuid) => selectedUuids.has(uuid))
        ) {
          addPrefix(position);
        }
      }
      prefix.sort((left, right) => left.byteOffset - right.byteOffset);
    }
    // 【補足】ここから第 2 段階。構造情報はもう不要なので解放し、構造予算をリセットしてから、
    // 第 2 段階で実際に持ち続けるもの（UUID 一覧と prefix）の分だけ申告し直す。
    structure.messages.clear();
    structure.compacts.length = 0;
    structure.metadata.length = 0;
    structure.latestMetadata.clear();
    structure.snapshots.clear();
    structure.replacements.length = 0;
    structure.commits.clear();
    selectedUuids.clear();
    attempt.resetStructure();
    for (const uuid of messageUuids)
      attempt.addStructure(stringBytes(uuid) + 64);
    attempt.addStructure(prefix.length * 64, prefix.length);
    attempt.resetRetained();

    const lines: ScannedTranscriptLine[] = [];
    const retain = (
      line: ScannedTranscriptLine,
      validatedNestedItems?: number,
    ) => {
      attempt.check();
      if (line.decoded.kind !== 'entry') return;
      const entry = line.decoded.entry;
      const nested = validatedNestedItems ?? attempt.validateValue(entry);
      attempt.retain(line.byteLength + 1, nested, !isTranscriptMessage(entry));
      // index、兼容图及投影只复制引用；在派生前为这些线性容器预留结构额度。
      // 嵌套项数量由 retain() 的 maxNestedItems 预算约束，此处条目数只统计
      // 物理记录，与 readBoundedTranscriptIndex 的口径保持一致。
      // インデックス、互換グラフ、投影は参照をコピーするだけ。これらを派生させる前に、線形コンテナ分の構造予算を確保する。
      // 入れ子要素数は retain() の maxNestedItems 予算で制約済みなので、ここでのエントリ数は物理レコードだけを数え、
      // readBoundedTranscriptIndex と同じ数え方にそろえる。
      attempt.addStructure(768 + nested * 24, 1);
      lines.push(line);
    };
    if (reuseFirstPass) {
      // 第一遍已解码全文件；按物理位置过滤尾段 + 前缀元数据直接复用。
      // order/line 天然处于全文件域，与两遍重读拼回的结果一致。
      // 1 回目で全ファイルをデコード済み。物理位置で「末尾部分 + 前置きメタデータ」に絞り込んでそのまま再利用する。
      // order / line は元々ファイル全体基準なので、2 回読み直して継ぎ合わせた結果と一致する。
      const prefixOffsets = new Set(
        prefix.map((position) => position.byteOffset),
      );
      for (const line of firstPassLines) {
        if (line.byteOffset >= start || prefixOffsets.has(line.byteOffset))
          retain(line);
      }
      firstPassLines.length = 0;
    } else {
      // 只合并相邻记录，避免为每条元数据重新分配扫描缓冲、发起 read。
      // 保留全文件 order；不能将范围内局部序号用于 compact 提交判定。
      // 隣り合うレコードだけをまとめて 1 回の読み取りにし、メタデータ 1 件ごとに走査バッファを確保し直して
      // read を発行するのを避ける。order はファイル全体基準のものを保つ。範囲内だけの局部番号を
      // compact の確定判定に使ってはいけない。
      // 【補足】`{ ...line, ...prefix[current++] }` はスプレッド構文で、走査結果の位置情報（範囲内の局部値）を
      // 1 回目で記録した全体基準の Position で上書きしている。
      for (let first = 0; first < prefix.length; ) {
        let end = first + 1;
        let endOffset = prefix[first].byteOffset + prefix[first].byteLength + 1;
        while (end < prefix.length && prefix[end].byteOffset === endOffset) {
          attempt.check();
          endOffset += prefix[end].byteLength + 1;
          end++;
        }
        let current = first;
        await scanner.consume(
          filePath,
          (line, nested) => retain({ ...line, ...prefix[current++] }, nested),
          {
            attempt,
            handle,
            snapshot,
            startOffset: prefix[first].byteOffset,
            endOffset: Math.min(snapshot.size, endOffset),
          },
        );
        first = end;
      }
      await scanner.consume(
        filePath,
        (line, nested) => {
          // 前缀 commit 与尾段边界必须处于同一全文件 order 域。
          // 前置き部分の commit 記録と末尾部分の境界は、同じ「ファイル全体基準の order」で比較できなければならない。
          // 【補足】start から読み始めると order は 0 から振り直されるので、境界の order を足して全体基準に戻している。
          retain({ ...line, order: line.order + (boundary?.order ?? 0) }, nested);
        },
        {
          attempt,
          handle,
          snapshot,
          startOffset: start,
        },
      );
    }
    prefix.length = 0;
    await assertSnapshot(filePath, handle, snapshot);
    await yieldToEventLoop();
    attempt.check();
    const index = await runTranscriptSteps(
      buildTranscriptIndexSteps({
        filePath,
        snapshot,
        startOffset: start,
        endOffset: snapshot.size,
        lines,
        diagnostics: [],
        bytesRead: snapshot.size,
      }),
      attempt,
    );
    await yieldToEventLoop();
    attempt.check();
    const result = await project(index, messageUuids, lines.length);
    await yieldToEventLoop();
    attempt.check();
    // 【補足】復元した会話チェーンに別セッションのメッセージが混ざっていたら、誤った履歴を
    // 別セッションに見せてしまう恐れがあるので 'unsafe' として拒否する。
    if (
      result.chain.some(
        (message) => message.sessionId && message.sessionId !== sessionId,
      )
    ) {
      throw new ResumeReadError('unsafe');
    }
    attempt.check();
    await assertSnapshot(filePath, handle, snapshot);
    attempt.check();
    runLogger.debug('[transcript.resume.read]', {
      strategy: startOffset === undefined ? 'bounded-full' : 'compact-tail',
      fileBytes: snapshot.size,
      ...attempt.stats,
      diagnosticCounts,
    });
    return result;
  } finally {
    await handle.close();
  }
}

// 【補足】第 1 段階で 1 行ごとに呼ばれ、エントリの種類に応じて Structure に位置情報を振り分ける。
// - 会話メッセージ: messages に登録。compact 境界なら compacts にも追加。別セッションなら mixedSession=true
// - file-history-snapshot: snapshots に登録
// - content-replacement: 差し替え対象の UUID 一覧とともに replacements に登録
// - それ以外のメタデータ: 後勝ちでよい種類は latestMetadata（キー単位で上書き）、そうでないものは metadata に追加。
//   active-leaf なら現在の葉（marker）と compact 確定記録（commits）も更新する
function collectStructure(
  structure: Structure,
  line: ScannedTranscriptLine,
  { attempt, sessionId }: ResumeTranscriptReadOptions,
): void {
  if (line.decoded.kind !== 'entry') return;
  const entry = line.decoded.entry;
  const position: Position = {
    byteOffset: line.byteOffset,
    byteLength: line.byteLength,
    order: line.order,
    line: line.line,
  };
  if (isTranscriptMessage(entry)) {
    attempt.addStructure(96 + stringBytes(entry.uuid, entry.sessionId));
    structure.messages.set(entry.uuid, {
      ...position,
      sessionId: entry.sessionId,
    });
    if (isCompactBoundary(entry)) {
      attempt.addStructure(
        128 + stringBytes(entry.uuid, entry.sessionId, entry.parentUuid),
      );
      structure.compacts.push({
        ...position,
        type: 'system',
        uuid: entry.uuid,
        sessionId: entry.sessionId,
        parentUuid: entry.parentUuid,
        preserved: !!entry.compactMetadata?.preservedSegment,
        requiresActiveLeafCommit: entry.requiresActiveLeafCommit,
      });
    }
    if (entry.sessionId !== sessionId) structure.mixedSession = true;
  } else if (entry.type === 'file-history-snapshot') {
    attempt.addStructure(80 + stringBytes(entry.messageId));
    structure.snapshots.set(entry.messageId, position);
  } else if (entry.type === 'content-replacement') {
    const targets: string[] = [];
    attempt.addStructure(80);
    for (const replacement of entry.replacements) {
      if (!hasReplacementTarget(replacement)) continue;
      attempt.addStructure(24 + stringBytes(replacement.messageUuid));
      targets.push(replacement.messageUuid);
    }
    structure.replacements.push({ ...position, targets });
  } else {
    // 只折叠 reducer 的 last-write-wins 标量；提交和 Worktree 历史事实不得折叠。
    // 畳み込む（最後の 1 件だけ残す）のは、reducer が「後勝ち（last-write-wins）」で扱うスカラー値だけ。
    // commit（active-leaf）や Worktree の履歴的な事実（worktree-state）は畳み込んではいけない。
    // 【補足】summary は leafUuid ごと、その他はタイプ + セッション ID ごとに 1 件。key が undefined なら全件残す。
    const key =
      entry.type === 'summary'
        ? `summary:${entry.leafUuid}`
        : entry.type !== 'active-leaf' && entry.type !== 'worktree-state'
          ? `${entry.type}:${entry.sessionId}`
          : undefined;
    attempt.addStructure(64 + stringBytes(key));
    if (key) structure.latestMetadata.set(key, position);
    else structure.metadata.push(position);
    if (entry.type === 'active-leaf') {
      if (entry.sessionId === sessionId)
        structure.marker = { leafUuid: entry.leafUuid };
      if (!entry.explicit && entry.compactBoundaryUuid) {
        attempt.addStructure(
          80 + stringBytes(entry.compactBoundaryUuid, entry.sessionId),
        );
      }
      recordCompactCommit(entry, line.order, structure.commits);
    }
  }
}

// 【補足】末尾から読み始めてよい compact 境界を選ぶ。どれか 1 つでも条件を満たさなければ undefined（全文読み）。
// 1. ファイルが COMPACT_TAIL_THRESHOLD_BYTES 以下、または他セッション混在 → 使わない（小さいなら全文で十分）
// 2. preserved でなく、このセッションのもので、確定済み（committed）の境界のうち最後のものを選ぶ
// 3. その境界が親を持つ（parentUuid !== null）なら独立した起点ではないので使わない
// 4. 境界より後ろに preserved な境界があれば使わない（前半の一部を保持すべき compact のため）
// 5. 現在の葉メッセージが境界より前・不明・別セッションなら使わない（末尾だけでは葉に辿り着けない）
function selectSafeBoundary(
  structure: Structure,
  snapshot: TranscriptFileSnapshot,
  sessionId: string,
  attempt: ResumeReadAttempt,
): CompactDescriptor | undefined {
  if (snapshot.size <= COMPACT_TAIL_THRESHOLD_BYTES || structure.mixedSession)
    return undefined;
  let boundary: CompactDescriptor | undefined;
  for (const candidate of structure.compacts) {
    attempt.check();
    if (
      !candidate.preserved &&
      candidate.sessionId === sessionId &&
      isCommittedCompactBoundary(candidate, candidate.order, structure.commits)
    )
      boundary = candidate;
  }
  // Writer 每次 compact 都写物理根边界（parentUuid=null，旧父节点保存在
  // logicalParentUuid），多次 compact 的会话最新边界同样是根；带父节点的边界
  // 不是可裁剪的独立起点，退回受限全读。
  // Writer は compact のたびに物理的なルート境界（parentUuid=null。元の親は logicalParentUuid に保存）を書く。
  // 何度も compact したセッションでも最新の境界はルートになる。親を持つ境界は、前を切り捨ててよい
  // 独立した起点ではないので、制限付きの全文読みに戻す。
  if (!boundary || boundary.parentUuid !== null) return undefined;
  const start = boundary.byteOffset;
  for (const candidate of structure.compacts) {
    attempt.check();
    if (candidate.byteOffset >= start && candidate.preserved) return undefined;
  }
  // collectResumeMessages 在普通截点清空旧正文，parent/provider 修复只消费尾段；
  // 不在这里重新证明已经被兼容层裁掉的图，全文件 UUID 种子仍独立保留。
  // collectResumeMessages は通常の区切り点で古い本文を捨て、親子関係やプロバイダー向けの修復は末尾部分だけを使う。
  // 互換レイヤーが既に切り捨てたグラフをここで改めて検証し直すことはしない。ファイル全体の UUID 一覧（種）は別途保持される。
  const leaf = structure.marker?.leafUuid;
  if (leaf) {
    const target = structure.messages.get(leaf);
    if (!target || target.byteOffset < start || target.sessionId !== sessionId)
      return undefined;
  }
  return boundary;
}

// 【補足】構造予算用に文字列のメモリ量を概算する。UTF-8 バイト数の 2 倍としているのは、
// JS の文字列が内部的に UTF-16（1 文字 2 バイト）で保持されることを踏まえた見積もり【推測】。
function stringBytes(...values: Array<string | null | undefined>): number {
  let bytes = 0;
  for (const value of values)
    if (typeof value === 'string')
      bytes += Buffer.byteLength(value, 'utf8') * 2;
  return bytes;
}

function snapshotFromStat(stat: Stats): TranscriptFileSnapshot {
  return {
    device: stat.dev,
    inode: stat.ino,
    size: stat.size,
    modifiedTimeMs: stat.mtimeMs,
    changedTimeMs: stat.ctimeMs,
  };
}

// 【補足】開いている fd の stat と、パスから開き直した stat の両方がスナップショットと一致することを確認する。
// fd 側だけだと「同じパスに別ファイルが置き換えられた」ケースを見逃すため、パス側も確認している。
async function assertSnapshot(
  filePath: string,
  handle: FileHandle,
  snapshot: TranscriptFileSnapshot,
): Promise<void> {
  if (
    !sameTranscriptSnapshot(snapshot, await handle.stat()) ||
    !(await matchesTranscriptSnapshot(filePath, snapshot))
  ) {
    throw new ResumeReadError('snapshot');
  }
}
