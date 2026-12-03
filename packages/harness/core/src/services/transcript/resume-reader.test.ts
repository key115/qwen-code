/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createSystemMessage,
  createToolResultMessage,
  createUserMessage,
} from '../../protocol/transcript/conversions.js';
import type { AssistantMessage } from '../../protocol/transcript/message.js';
import type {
  Entry,
  TranscriptMessage,
  TranscriptWorktreeSession,
} from '../../protocol/transcript/entry.js';
import { WriterCoordinator } from './append-coordinator.js';
import { SessionTranscriptWriter } from './session-writer.js';
import {
  TranscriptRepository,
  createBoundedResumeReadState,
  type ResumeTranscriptResult,
} from './repository.js';
import { readBoundedTranscript } from './resume-reader.js';
import type { TranscriptIndex } from './index.js';
import {
  beginResumeRead,
  type ResumeReadLimits,
} from './resume-read-budget.js';
import { EntryScanner } from './scanner.js';
import { TranscriptStore } from './store.js';
import { createSessionResumeWriterBinding, type SessionResumeData } from '../sessionResumeData.js';

// 【補足】このファイルの役割: セッション再開（resume）用の「上限付き読み込み（bounded read）」の
// 結合テスト。対象は resume-reader.ts の readBoundedTranscript() と、それを使う
// repository.ts の TranscriptRepository.readForResume() / readForFork()。
// 背景: トランスクリプト（JSONL）は会話が長くなると数十〜数百 MB になる。会話圧縮（compact）を
// した後なら、再開に必要なのは「最新の compact 境界（compact_boundary）以降の尾部（tail）」と
// セッションメタデータだけなので、境界より前の古い本文は読み飛ばす「尾部の高速経路（fast path）」を取る。
// ただし Writer（session-writer.ts）が重複排除に使う「ファイル全体の UUID 一覧」は必ず全部集める。
// 読み方の概要:
//   1. 1 回目の走査（構造パス）: 全行を読み、メッセージ位置・compact 境界・メタデータ位置を集める
//   2. 安全な境界を選ぶ（selectSafeBoundary）。安全と証明できなければ全体を読む／'unsafe' で拒否する
//   3. 2 回目の走査: 境界以降と必要なメタデータ範囲だけを読み直す
//      （予算が無制限の既定時は 1 回目のデコード結果を再利用して 2 回目を省略する）
// テストの多くは expectFullParity() で「全体を読む従来経路（resolveSession）と結果が一致するか」を対拍
// （parity check: 2 つの実装の出力を突き合わせる検証）している。
// ※ テスト名やコメントの多くが中国語なので、各所に日本語の訳・説明を付けている。

// 隔离日志副作用；scanner、Repository、兼容图和 Writer 均使用真实实现。
// （訳）ログ出力の副作用だけを隔離する。scanner・Repository・互換グラフ・Writer はすべて本物の実装を使う。
// 【補足】vi.mock でロガーと診断用フックを空の関数に置き換え、テスト出力を汚さないようにしている。
vi.mock('../../utils/runLogger.js', () => ({
  runLogger: {
    log: vi.fn(),
    debug: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
  },
}));
vi.mock('../../utils/diagnosticInterceptors.js', () => ({
  emitSessionPhaseFinished: vi.fn(),
}));

// 【補足】一時ディレクトリの記録、固定のセッション ID と作業ディレクトリ（cwd）。
const tempDirs: string[] = [];
const sessionId = 'bounded-session';
const cwd = path.resolve(os.tmpdir(), 'bounded-resume-project');

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(
    tempDirs
      .splice(0)
      .map((dir) => fs.rm(dir, { recursive: true, force: true })),
  );
});

// 【補足】一時ディレクトリ内の session.jsonl のパスを返す（ファイル自体はまだ作らない）。
async function tempFile() {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'bounded-resume-'));
  tempDirs.push(directory);
  return path.join(directory, 'session.jsonl');
}

// 【補足】エントリを JSONL の行としてファイル末尾に直接追記するヘルパー。Writer を通さずに
// 「異常なデータ」や「後から追記されたデータ」を作るのに使う。
async function append(filePath: string, entries: readonly Entry[]) {
  for (const entry of entries)
    await fs.appendFile(filePath, `${JSON.stringify(entry)}\n`);
}

// 【補足】指定 UUID のアシスタント（LLM の応答）メッセージを作るヘルパー。
function assistant(uuid: string, text = 'answer'): AssistantMessage {
  return {
    type: 'assistant',
    uuid,
    timestamp: '2026-01-01T00:00:00.000Z',
    message: {
      id: `provider-${uuid}`,
      type: 'message',
      role: 'assistant',
      model: 'test-model',
      stop_reason: 'end_turn',
      stop_sequence: null,
      content: [{ type: 'text', text, citations: null }],
    },
  } as AssistantMessage;
}

/** 真实 Writer 产生断开的 parent、指回旧历史的 logicalParent 和隐式提交。 */
// （訳）本物の Writer を使い、「切断された parent」「古い履歴を指す logicalParent」「暗黙のコミット」を含む
// トランスクリプトを作る。
// 【補足】通常の compact を行ったファイルを作る共通フィクスチャ。手順:
//   1. oldBytes バイトの本文を持つ古いやり取り（old-N / old-answer-N）を oldCount 回書く
//   2. タイトル・タグ・ワークスペース・実行時設定などのメタデータを書く
//   3. dependencies が true なら worktree 状態・ファイル履歴スナップショット・内容置換
//      （content-replacement: 大きなツール出力を短い代替文字列に差し替えた記録）も書く
//   4. compact 境界（parentUuid は null、logicalParentUuid は直前の古いメッセージ）→ 要約 → 尾部の応答を書く
// 既定では古い本文が 1MiB × 6 = 約 6MiB になり、尾部の高速経路の対象になる。
async function ordinaryCompact(
  oldBytes = 1024 * 1024,
  oldCount = 6,
  dependencies = false,
) {
  const filePath = await tempFile();
  const coordinator = new WriterCoordinator({ flushIntervalMs: 0 });
  const writer = new SessionTranscriptWriter({
    channel: await coordinator.acquire(filePath),
    sessionId,
    cwd,
    entrypoint: 'test',
  });
  const boundary = createSystemMessage('compact_boundary', 'compacted');
  const summary = createUserMessage('summary');
  summary.isCompactSummary = true;
  const tail = assistant('tail-answer');
  const worktree: TranscriptWorktreeSession = {
    originalCwd: cwd,
    worktreePath: path.join(cwd, 'checkout'),
    worktreeCwd: path.join(cwd, 'checkout', 'app'),
    worktreeName: 'checkout',
    sessionId,
  };
  try {
    for (let index = 0; index < oldCount; index++) {
      const old = createUserMessage('old prompt');
      old.uuid = `old-${index}`;
      await writer.recordMessages(
        [old, assistant(`old-answer-${index}`, 'x'.repeat(oldBytes))],
        undefined,
        { immediate: true },
      );
    }
    await writer.recordCustomTitle('title');
    await writer.recordAiTitle('ai-title');
    await writer.recordTag('tag');
    await writer.recordWorkspaceDirectories([cwd]);
    await writer.recordRuntimeConfig({ model: 'test-model' });
    if (dependencies) {
      await writer.recordWorktreeState(worktree);
      await writer.recordWorktreeState(null);
      await writer.recordFileHistorySnapshot({
        messageId: summary.uuid,
        snapshot: {
          messageId: summary.uuid,
          timestamp: new Date('2026-01-01'),
          trackedFileBackups: {},
        },
        isSnapshotUpdate: false,
      });
      await writer.recordFileHistorySnapshot({
        messageId: tail.uuid,
        snapshot: {
          messageId: tail.uuid,
          timestamp: new Date('2026-01-01'),
          cwd,
          trackedFileBackups: {},
        },
        isSnapshotUpdate: false,
      });
      await writer.recordContentReplacement([
        {
          messageUuid: tail.uuid,
          blockIndex: 0,
          originalType: 'text',
          stubContent: 'first',
        },
      ]);
    }
    await writer.recordMessages([boundary, summary, tail], undefined, {
      immediate: true,
    });
    if (dependencies) {
      await writer.recordContentReplacement([
        {
          messageUuid: tail.uuid,
          blockIndex: 0,
          originalType: 'text',
          stubContent: 'second',
        },
      ]);
    }
  } finally {
    await writer.close();
    await coordinator.close();
  }
  return { filePath, boundary, summary, tail, worktree };
}

// 【補足】予算（limits）付きで readForResume() を 1 回実行し、結果と予算の使用統計を返すヘルパー。
// finally で必ず finish() してプロセス全体の読み込みリースを解放する。
async function read(filePath: string, limits: Partial<ResumeReadLimits> = {}) {
  const attempt = await beginResumeRead({ limits });
  try {
    const result = await new TranscriptRepository().readForResume(filePath, {
      sessionId,
      attempt,
    });
    return { result, stats: attempt.stats };
  } finally {
    attempt.finish();
  }
}

// 【補足】上限付き読み込み（readForResume）の結果が、全体を読む従来経路（resolveSession）と
// あらゆる項目（messages / chain / メタデータ / ファイル履歴 / 内容置換 / Writer 状態 / worktree 状態）で
// 一致することを確認するヘルパー。さらに、上限付きの結果は巨大な index を保持しない
// （not.toHaveProperty('index')）ことも確認する。メモリ節約のため。
async function expectFullParity(
  filePath: string,
  limits?: Partial<ResumeReadLimits>,
) {
  const repository = new TranscriptRepository();
  const full = await repository.resolveSession(filePath, { sessionId });
  expect(full).not.toBeNull();
  const expectedState = repository.createResumeReadState(full!, sessionId);
  const attempt = await beginResumeRead({ limits });
  try {
    const bounded = await repository.readForResume(filePath, {
      sessionId,
      attempt,
    });
    expect(bounded).not.toBeNull();
    expect(bounded!.messages).toEqual(full!.messages);
    expect(bounded!.chain).toEqual(full!.chain);
    expect(bounded!.metadata).toEqual(full!.index.metadata);
    expect(bounded!.fileHistorySnapshots).toEqual(full!.fileHistorySnapshots);
    expect(bounded!.contentReplacements).toEqual(full!.contentReplacements);
    expect(bounded!.writerState).toEqual(expectedState.writerState);
    expect(bounded!.worktreeStates).toEqual(expectedState.worktreeStates);
    expect(createBoundedResumeReadState(bounded!)).toEqual({
      ...expectedState,
      attempt,
    });
    expect(bounded).not.toHaveProperty('index');
    return bounded!;
  } finally {
    attempt.finish();
  }
}

// 【補足】以下、テスト名が中国語のものは直前に日本語で意味を書いている。
describe('bounded transcript resume', () => {
  // 【補足】テスト名の意味: 「古いメタデータが異常でも compact-tail を妨げず、小さな尾部だけを保持し、
  // ファイル全体の UUID も保持する」。ファイル先頭に壊れた file-history-snapshot と、null を含む
  // content-replacement を挿入しても、読み込みは成功し、壊れた部分だけが無視されることを確認する。
  // 読み込みによってファイルが書き換えられない（読み取り専用）ことも最後に確認している。
  it('旧元数据异常不阻断 compact-tail，仍只保留小尾段并保留全文件 UUID', async () => {
    const fixture = await ordinaryCompact();
    const original = await fs.readFile(fixture.filePath, 'utf8');
    const prefix = [
      {
        type: 'file-history-snapshot',
        messageId: fixture.tail.uuid,
        isSnapshotUpdate: false,
        snapshot: {},
      },
      {
        type: 'content-replacement',
        sessionId,
        replacements: [
          null,
          {
            messageUuid: fixture.tail.uuid,
            blockIndex: 0,
            originalType: 'text',
            stubContent: 'stub',
          },
        ],
      },
    ].map((entry) => JSON.stringify(entry)).join('\n') + '\n';
    await fs.writeFile(fixture.filePath, prefix + original);
    const { result, stats } = await read(fixture.filePath, {
      maxRetainedBytes: 64 * 1024,
    });
    expect(result?.messages.map((message) => message.uuid)).toContain(
      fixture.tail.uuid,
    );
    expect(result?.writerState.messageUuids).toContain('old-0');
    expect(result?.fileHistorySnapshots).toEqual([]);
    expect(result?.contentReplacements.get(sessionId)).toHaveLength(1);
    expect(stats.retainedBytes).toBeLessThan(64 * 1024);
    expect(await fs.readFile(fixture.filePath, 'utf8')).toBe(prefix + original);
  });

  // 【補足】CodeMode（スクリプトから複数ツールを呼ぶ実行モード）や Wait の結果を含むツール結果を
  // 書いた後でも、再開してさらに追記できることを、ペイロードの大きさ 3 パターンで確認する。
  //   - 'combined bytes': 文字列が巨大 / 'nested items': 配列要素が大量 / 'small': 小さい
  // 大きい場合、履歴に保存されるホスト側の詳細結果は 'Tool output omitted from history.' に
  // 置き換えられ（履歴肥大化の防止）、小さい場合はそのまま保存される。元のオブジェクト（calls）は変更されない。
  // 最後に再開状態から Writer を初期化して追記し、新メッセージの親がツール結果になることを確認する。
  it.each(['combined bytes', 'nested items', 'small'] as const)(
    'can resume and append after CodeMode and Wait results with %s',
    async (size) => {
      const filePath = await tempFile();
      const coordinator = new WriterCoordinator({ flushIntervalMs: 0 });
      const openWriter = async () =>
        new SessionTranscriptWriter({
          channel: await coordinator.acquire(filePath),
          sessionId,
          cwd,
          entrypoint: 'test',
        });
      const payload =
        size === 'combined bytes'
          ? '界'.repeat(1_400_000)
          : size === 'nested items'
            ? Array(26_000).fill(0)
            : 'detail';
      const calls = [false, true].map((is_error, index) => ({
        name: 'Read',
        callId: 'call-' + index,
        status: is_error ? 'error' : 'completed',
        hostResult: { is_error, content: 'output', tool_use_result: payload },
      }));
      const code = {
        type: 'tool_result' as const,
        tool_use_id: 'script',
        is_error: false,
        content: 'model output',
        toolUseResult: {
          type: 'code_mode',
          callsMode: 'delta',
          rootToolUseId: 'exec',
          calls,
        },
      };
      const other = {
        type: 'tool_result' as const,
        tool_use_id: 'plain',
        content: 'ok',
        is_error: false,
        toolUseResult: { value: 9 },
      };
      const grouped = size === 'nested items';
      const parent = assistant('parent');
      const message = createToolResultMessage(
        grouped ? [code, other] : [code],
        parent.uuid,
      );
      let writer = await openWriter();
      try {
        await writer.recordMessages(
          [createUserMessage('start'), parent, message],
          undefined,
          { immediate: true },
        );
        await writer.close();
        const { result } = await read(filePath);
        const restored = result!.messages.find(
          (item) => item.uuid === message.uuid,
        );
        expect(restored?.type).toBe('user');
        if (restored?.type !== 'user') throw new Error('Missing tool result');
        expect(restored.message.content).toEqual(message.message.content);
        const saved = grouped
          ? (restored.toolUseResult as unknown[])
          : [restored.toolUseResult];
        const savedCalls =
          size === 'small'
            ? calls
            : calls.map((call) => ({
                ...call,
                hostResult: {
                  content: 'Tool output omitted from history.',
                  is_error: call.hostResult.is_error,
                },
              }));
        expect(saved[0]).toEqual({ ...code.toolUseResult, calls: savedCalls });
        if (grouped) expect(saved[1]).toEqual(other.toolUseResult);
        expect(calls[0].hostResult.tool_use_result).toBe(payload);
        writer = await openWriter();
        writer.initializeExistingTranscript(
          result!.writerState.messageUuids,
          result!.writerState.mainParentUuid,
        );
        const next = createUserMessage('continue');
        await writer.recordMessages([next], undefined, { immediate: true });
        const continued = (await read(filePath)).result!;
        expect(continued.chain.at(-1)).toMatchObject({
          uuid: next.uuid,
          parentUuid: message.uuid,
        });
      } finally {
        await writer.close();
        await coordinator.close();
      }
    },
  );

  // 【補足】テスト名の意味: 「fork（セッションの分岐コピー）は flush 後に、旧上限 64MiB を超える完全な履歴を復元する」。
  // fork は全履歴が必要なので尾部の高速経路は使わない。beforeStrongRead フックで読み込み直前に
  // 追記されたタイトルも反映されること、終了後にリースが解放されて次の読み込みが始められることを確認する。
  it('fork 在 flush 后恢复超过原 64 MiB 上限的完整历史', async () => {
    const { filePath, tail } = await ordinaryCompact(1024 ** 2, 65);
    const scanner = new EntryScanner();
    const consume = vi.spyOn(scanner, 'consume');
    const repository = new TranscriptRepository({
      scanner,
      beforeStrongRead: async () => {
        await append(filePath, [
          { type: 'custom-title', sessionId, customTitle: 'flushed title' },
        ]);
      },
    });
    expect((await fs.stat(filePath)).size).toBeGreaterThan(64 * 1024 ** 2);
    const result = await repository.readForFork(filePath, sessionId);
    expect(result?.chain).toHaveLength(133);
    expect(result?.chain[0].uuid).toBe('old-0');
    expect(result?.chain.at(-1)?.uuid).toBe(tail.uuid);
    expect(result?.metadata.customTitles.get(sessionId)).toBe('flushed title');
    expect(consume).toHaveBeenCalled();
    const next = await beginResumeRead({ limits: { timeoutMs: 1000 } });
    next.finish();
  });

  // 【補足】compact 境界の無い 64MiB 超の履歴でも（以前の上限で拒否されずに）再開でき、
  // 追記した新メッセージが直前の末尾メッセージにつながることを確認する。
  it('resumes and appends to history above 64 MiB without a compact boundary', async () => {
    const filePath = await tempFile();
    const coordinator = new WriterCoordinator({ flushIntervalMs: 0 });
    const writer = new SessionTranscriptWriter({
      channel: await coordinator.acquire(filePath),
      sessionId,
      cwd,
      entrypoint: 'test',
    });
    try {
      for (let i = 0; i < 65; i++) {
        await writer.recordMessages(
          [createUserMessage('x'.repeat(1024 ** 2))],
          undefined,
          { immediate: true },
        );
      }
      expect((await fs.stat(filePath)).size).toBeGreaterThan(64 * 1024 ** 2);
      const first = (await read(filePath)).result!;
      expect(first.chain).toHaveLength(65);
      expect(first.writerState.messageUuids).toHaveLength(65);
      const tail = createUserMessage('continued');
      await writer.recordMessages([tail], undefined, { immediate: true });
      const second = (await read(filePath)).result!;
      expect(second.chain).toHaveLength(66);
      expect(second.chain.at(-1)).toMatchObject({
        uuid: tail.uuid,
        parentUuid: first.chain.at(-1)!.uuid,
      });
    } finally {
      await writer.close();
      await coordinator.close();
    }
  });

  // 【補足】テスト名の意味: 「先頭側のメタデータ同士の間にある古い本文は読み直さず、
  // タイトル中の "compact_boundary" という文字列は（境界と誤認せず）そのまま保持する」。
  // 有限の予算を指定すると 2 回走査になり、2 回目では境界より前のメタデータ行だけを範囲指定で
  // 読み直す。その範囲がすべて 64KiB 未満（＝古い巨大本文を含まない）であることを確認する。
  it('前缀元数据之间的旧正文不被重新读取，保留 compact_boundary 字面值', async () => {
    const { filePath } = await ordinaryCompact();
    const source = await fs.readFile(filePath, 'utf8');
    const title = source.split('\n').find((line) => line.includes('"custom-title"'))!;
    const metadata = JSON.parse(title);
    metadata.customTitle = 'literal "compact_boundary"';
    // 把标题移到旧正文前，制造两个不相邻的保留范围。
    // （訳）タイトル行を古い本文より前に移し、隣接しない 2 つの保持範囲を作る。
    await fs.writeFile(filePath, JSON.stringify(metadata) + '\n' + source.split('\n').filter((line) => !line || JSON.parse(line).type !== 'custom-title').join('\n'));
    const consume = vi.spyOn(EntryScanner.prototype, 'consume');
    // 显式有限预算走两遍流式读取，前缀按相邻范围合并重读。
    // （訳）有限の予算を明示すると 2 回のストリーミング読み込みになり、先頭側は隣接する範囲を結合して読み直す。
    const result = await expectFullParity(filePath, {
      maxRetainedBytes: 1024 * 1024,
    });
    const prefixReads = consume.mock.calls.filter(([, , options]) =>
      options.startOffset !== undefined && options.endOffset !== undefined,
    );
    expect(prefixReads.length).toBeGreaterThan(1);
    expect(prefixReads[0][2].endOffset).toBe(Buffer.byteLength(JSON.stringify(metadata)) + 1);
    expect(prefixReads.every(([, , options]) => options.endOffset! - options.startOffset! < 64 * 1024)).toBe(true);
    expect(result.metadata.customTitles.get(sessionId)).toBe('literal "compact_boundary"');
  });

  // 【補足】テスト名の意味: 「既定（予算なし）の読み込みは 1 回の走査でデコード結果を再利用し、
  // 先頭側も尾部も読み直さない」。consume が 1 回しか呼ばれないことで確認する。
  it('默认无预算读取单遍复用解码结果，不重读前缀与尾段', async () => {
    const { filePath } = await ordinaryCompact();
    const source = await fs.readFile(filePath, 'utf8');
    const title = source.split('\n').find((line) => line.includes('"custom-title"'))!;
    const metadata = JSON.parse(title);
    metadata.customTitle = 'literal "compact_boundary"';
    await fs.writeFile(filePath, JSON.stringify(metadata) + '\n' + source.split('\n').filter((line) => !line || JSON.parse(line).type !== 'custom-title').join('\n'));
    const consume = vi.spyOn(EntryScanner.prototype, 'consume');
    const result = await expectFullParity(filePath);
    // 只有结构遍一次 consume；尾段与前缀元数据直接复用第一遍解码。
    // （訳）consume は構造パスの 1 回だけ。尾部と先頭側メタデータは 1 回目のデコード結果をそのまま再利用する。
    expect(consume).toHaveBeenCalledTimes(1);
    expect(consume.mock.calls[0][2].startOffset).toBeUndefined();
    expect(result.metadata.customTitles.get(sessionId)).toBe('literal "compact_boundary"');
  });

  // 【補足】テスト名の意味: 「1 回走査で保持する量が内部上限を超えたら 2 回走査に切り替え（降格し）、
  // 投影（projection）に渡す入力は 1 回走査の場合と同じになる」。
  // readBoundedTranscript() の第 5 引数で内部上限を 4KiB に下げて降格を強制し、
  // 両方の経路で投影関数に渡された index の中身が一致することを確認する。
  it('单遍保留超过内部上限时降级两遍读取，投影输入与单遍一致', async () => {
    const { filePath } = await ordinaryCompact();
    const consume = vi.spyOn(EntryScanner.prototype, 'consume');
    const indexes: TranscriptIndex[] = [];
    const project = async (index: TranscriptIndex) => {
      indexes.push(index);
      return { chain: [] } as unknown as ResumeTranscriptResult;
    };
    const attempt = await beginResumeRead();
    try {
      await readBoundedTranscript(filePath, { sessionId, attempt }, new EntryScanner(), project);
      expect(consume).toHaveBeenCalledTimes(1);
      consume.mockClear();
      // 注入小上限强制降级：结构遍中途释放保留行，落回两遍流式读取。
      // （訳）小さな上限を注入して降格を強制する: 構造パスの途中で保持中の行を解放し、2 回のストリーミング読み込みに戻る。
      await readBoundedTranscript(filePath, { sessionId, attempt }, new EntryScanner(), project, 4 * 1024);
      expect(consume.mock.calls.length).toBeGreaterThan(1);
      const positions = (index: TranscriptIndex) =>
        index.entriesInFileOrder.map(({ byteOffset, order, entry }) => [byteOffset, order, entry]);
      expect(positions(indexes[1])).toEqual(positions(indexes[0]));
      expect(indexes[1].messagesByUuid).toEqual(indexes[0].messagesByUuid);
    } finally {
      attempt.finish();
    }
  });

  // 【補足】resumeSessionAt で過去の特定メッセージ（old-answer-0）から再開する場合のテスト。
  //   - 会話は指定位置で切り詰められるが、ファイル履歴スナップショットは指定位置より後のものも保持する
  //   - Writer 取得時にファイルが更新されていた（タイトル追記）ためスナップショット再試行が 1 回起き、
  //     その再読み込み後も再開位置が再適用される（末尾が old-answer-0 のまま、タイトルは 'updated'）
  //   - 次に書いたメッセージの親が old-answer-0 になる（そこから会話が分岐する）
  it('preserves a historical resume point and reapplies it when Writer snapshot refreshes', async () => {
    const fixture = await ordinaryCompact(16, 2, true);
    const attempt = await beginResumeRead();
    const store = new TranscriptStore();
    try {
      const candidate = await store.repository().readForResume(fixture.filePath, {
        sessionId,
        attempt,
        resumeSessionAt: 'old-answer-0',
      });
      expect(candidate).not.toBeNull();
      const data: SessionResumeData = {
        sessionId,
        sessionPath: fixture.filePath,
        messages: [...candidate!.messages],
        fileHistorySnapshots: [...candidate!.fileHistorySnapshots],
        directories: [cwd],
        originalCwd: cwd,
        transcriptReadState: createBoundedResumeReadState(candidate!),
        resumeAttempt: attempt,
      };
      expect(data.messages.at(-1)?.uuid).toBe('old-answer-0');
      // 只截断对话；文件回滚仍需要恢复点之后的历史快照。
      // （訳）切り詰めるのは会話だけ。ファイルの巻き戻し（rewind）には再開位置より後の履歴スナップショットも必要。
      expect(
        data.fileHistorySnapshots?.map((snapshot) => snapshot.messageId),
      ).toEqual([fixture.tail.uuid]);
      expect(data.transcriptReadState?.writerState.messageUuids).toContain(fixture.tail.uuid);
      const binding = createSessionResumeWriterBinding(data, cwd)!;
      await append(fixture.filePath, [{ type: 'custom-title', sessionId, customTitle: 'updated' }]);
      const writer = await store.acquireSessionWriter({
        filePath: fixture.filePath, sessionId, cwd, entrypoint: 'test',
        coldResume: { attempt }, resume: binding,
      });
      expect(data.messages.at(-1)?.uuid).toBe('old-answer-0');
      expect(data.transcriptReadState?.writerState.mainParentUuid).toBe('old-answer-0');
      expect(data.customTitle).toBe('updated');
      expect(
        data.fileHistorySnapshots?.map((snapshot) => snapshot.messageId),
      ).toEqual([fixture.tail.uuid]);
      expect(attempt.stats.snapshotRetries).toBe(1);
      const next = createUserMessage('continue selected history');
      next.uuid = 'after-selected-point';
      await writer.recordMessages([next]);
      await writer.flush();
      const index = await store.repository().loadIndex(fixture.filePath);
      expect(index?.messagesByUuid.get(next.uuid)?.parentUuid).toBe('old-answer-0');
      await writer.close();
    } finally {
      attempt.finish();
      await store.close();
    }
  });

  // 【補足】テスト名の意味: 「本物の通常 compact で書かれた logicalParent（古い履歴を指す論理的な親）が
  // あっても高速経路を拒否せず、復元結果は full（全体読み込み）と一致する」。
  // 保持メッセージ数がファイル全体の UUID 数より少ない（＝古い本文を読み飛ばした）ことも確認する。
  it('真实普通 compact 的 logicalParent 不拒绝快路径，恢复事实与 full 一致', async () => {
    const fixture = await ordinaryCompact(undefined, undefined, true);
    const bounded = await expectFullParity(fixture.filePath);
    expect(bounded.retainedMessageCount).toBeLessThan(
      bounded.writerState.messageUuids.length,
    );
    expect(bounded.chain[0]).toMatchObject({
      uuid: fixture.boundary.uuid,
      parentUuid: null,
      logicalParentUuid: 'old-answer-5',
    });
    expect(bounded.originalCwd).toBe(cwd);
    expect(bounded.metadata.worktreeSessions.get(sessionId)).toBeNull();
    expect(
      bounded.fileHistorySnapshots.map((snapshot) => snapshot.messageId),
    ).toEqual([fixture.tail.uuid]);
    expect(
      bounded.contentReplacements
        .get(sessionId)
        ?.map((replacement) => replacement.stubContent),
    ).toEqual(['first', 'second']);
  });

  // 【補足】テスト名の意味: 「本物のコールド再開（cold resume: 別プロセス起動直後の再開）した Writer は、
  // ファイル全体の UUID で古いメッセージを重複排除し、新しいメッセージを永続化済みの末尾につなげる」。
  // 尾部しか読んでいなくても、古い old-0 を再送したときに二重に書かれないことを確認する。
  it('真实冷恢复 Writer 用全文件 UUID 去重旧消息，新消息接到持久化尾', async () => {
    const fixture = await ordinaryCompact();
    const store = new TranscriptStore();
    const attempt = await beginResumeRead();
    try {
      const result = await store.repository().readForResume(fixture.filePath, {
        sessionId,
        attempt,
      });
      const writer = await store.acquireSessionWriter({
        filePath: fixture.filePath,
        sessionId,
        cwd,
        entrypoint: 'test',
        coldResume: { attempt },
        resume: {
          state: createBoundedResumeReadState(result!),
          onRefresh: () => () => undefined,
        },
      });
      const replay = createUserMessage('replayed old message');
      replay.uuid = 'old-0';
      const next = createUserMessage('continue');
      next.uuid = 'continued-message';
      // Writer 接收消息序列：重放旧 UUID 后附当前链，parent 由该序列决定。
      // （訳）Writer はメッセージ列を受け取る: 古い UUID を再送した後に現在の鎖を続け、parent はこの列の並びで決まる。
      await writer.recordMessages([replay, ...result!.messages, next], undefined, {
        immediate: true,
      });
      const index = await store.repository().loadIndex(fixture.filePath);
      expect(
        index!.entriesInFileOrder.filter(
          ({ entry }) => 'uuid' in entry && entry.uuid === replay.uuid,
        ),
      ).toHaveLength(1);
      expect(index!.messagesByUuid.get(next.uuid)?.parentUuid).toBe(
        fixture.tail.uuid,
      );
      await writer.close();
    } finally {
      attempt.finish();
      await store.close();
    }
  });

  // 【補足】テスト名の意味: 「compact が無い場合や、しきい値（5MiB）以下の通常 compact では、
  // 完全な鎖と UUID の順序を保つ」（高速経路を使わず全メッセージを保持する）。
  it('没有 compact 及阈值内普通 compact 保持完整链和 UUID 顺序', async () => {
    const fixture = await ordinaryCompact(32, 2);
    const bounded = await expectFullParity(fixture.filePath);
    expect(bounded.retainedMessageCount).toBe(
      bounded.writerState.messageUuids.length,
    );
    const filePath = await tempFile();
    const message: TranscriptMessage = {
      ...createUserMessage('plain'),
      sessionId,
      parentUuid: null,
      isSidechain: false,
      cwd,
      userType: 'external',
      version: 'test',
    };
    await append(filePath, [message]);
    await expectFullParity(filePath);
  });

  // 【補足】テスト名の意味: 「古い本文だけが大きくなり、構造と尾部が同じなら、常駐する本文の予算使用量は
  // 履歴テキストの量に比例して増えない」。古い本文 6MiB と 12MiB のファイルで、保持バイト数・構造バイト数が
  // 同じで、読んだバイト数（bytesRead）だけが増えることを確認する。
  it('旧正文增大而结构和尾段固定时，驻留正文预算不随历史文本增长', async () => {
    const smaller = await ordinaryCompact(1024 * 1024, 6);
    const larger = await ordinaryCompact(2 * 1024 * 1024, 6);
    const a = await read(smaller.filePath, { maxRetainedBytes: 64 * 1024 });
    const b = await read(larger.filePath, { maxRetainedBytes: 64 * 1024 });
    expect(a.result!.retainedMessageCount).toBe(3);
    expect(b.result!.retainedMessageCount).toBe(3);
    expect(a.stats.retainedBytes).toBeLessThan(64 * 1024);
    expect(b.stats.retainedBytes).toBeLessThan(64 * 1024);
    expect(b.stats.retainedBytes).toBe(a.stats.retainedBytes);
    expect(b.stats.structureBytes).toBe(a.stats.structureBytes);
    expect(b.stats.bytesRead).toBeGreaterThan(a.stats.bytesRead);
  });

  // 【補足】テスト名の意味: 「%s の依存関係が安全と証明できない場合、予算を超える full 読み込みを拒否し、
  // 黙って別の分岐に切り替えたりしない」。境界より前の履歴に依存する 3 パターン:
  //   - 'rewind'       : 明示的な active-leaf が境界より前のメッセージを指している（巻き戻し）
  //   - 'preserved'    : preservedSegment で境界より前の範囲を残す compact がある
  //   - 'mixed-session': 別セッション ID のメッセージが混在している
  // どれも尾部だけでは正しく復元できず、全体を読むには予算が足りないので reason 'unsafe' で失敗する。
  it.each(['rewind', 'preserved', 'mixed-session'] as const)(
    '%s 依赖不能证明安全时拒绝超预算 full，不静默切换分支',
    async (scenario) => {
      const fixture = await ordinaryCompact();
      const full = await new TranscriptRepository().resolveSession(
        fixture.filePath,
        { sessionId },
      );
      const entries: Entry[] =
        scenario === 'rewind'
          ? [
              {
                type: 'active-leaf',
                sessionId,
                leafUuid: 'old-answer-5',
                explicit: true,
                timestamp: 1,
              },
            ]
          : scenario === 'preserved'
            ? [
                {
                  ...full!.chain[0],
                  uuid: 'preserved-boundary',
                  compactMetadata: {
                    trigger: 'manual',
                    preTokens: 1,
                    preservedSegment: {
                      headUuid: 'old-0',
                      tailUuid: 'old-answer-5',
                      anchorUuid: fixture.summary.uuid,
                    },
                  },
                } as TranscriptMessage,
              ]
            : [
                {
                  ...full!.chain.at(-1)!,
                  uuid: 'other-session',
                  sessionId: 'other-session',
                },
              ];
      await append(fixture.filePath, entries);
      await expect(
        read(fixture.filePath, { maxRetainedBytes: 64 * 1024 }),
      ).rejects.toMatchObject({ reason: 'unsafe' });
    },
  );

  // 【補足】テスト名の意味: 「%s の古い本文は通常 compact で切り捨て済みであり、尾部は full と同じ互換投影を再利用する」。
  // 尾部に、古いメッセージと同じ UUID（duplicate）・境界より前を親に持つ（cross-parent）・
  // プロバイダーのメッセージ ID を親に持つ（provider-parent）メッセージを追加しても、
  // 高速経路のまま全体読み込みと同じ結果になることを確認する。
  it.each(['duplicate', 'cross-parent', 'provider-parent'] as const)(
    '%s 的旧正文已被普通 compact 裁掉，尾段复用 full 兼容投影',
    async (scenario) => {
      const fixture = await ordinaryCompact();
      const full = await new TranscriptRepository().resolveSession(
        fixture.filePath,
        { sessionId },
      );
      const tail = full!.chain.at(-1)!;
      const child: TranscriptMessage = scenario === 'duplicate'
        ? { ...tail, uuid: 'old-0' }
        : scenario === 'cross-parent'
          ? { ...tail, uuid: 'cross-parent', parentUuid: 'old-answer-5' }
          : {
              ...tail,
              uuid: 'provider-child',
              parentUuid: `provider-${fixture.tail.uuid}`,
              message: assistant('old-answer-5').message,
            } as TranscriptMessage;
      await append(fixture.filePath, [
        child,
        {
          type: 'active-leaf',
          sessionId,
          leafUuid: child.uuid,
          explicit: true,
          timestamp: 1,
        },
      ]);
      const bounded = await expectFullParity(fixture.filePath);
      expect(bounded.chain.at(-1)?.uuid).toBe(child.uuid);
      expect(bounded.retainedMessageCount).toBeLessThan(
        bounded.writerState.messageUuids.length,
      );
    },
  );

  // 【補足】テスト名の意味: 「安全でない（境界より前を指す）小さなファイルは上限付きの full 読み込みを使い、
  // 旧経路と同じ分岐の意味になる（対拍で一致する）」。
  it('不安全小文件使用受限 full，与旧路径分支语义对拍', async () => {
    const fixture = await ordinaryCompact(32, 2);
    await append(fixture.filePath, [
      {
        type: 'active-leaf',
        sessionId,
        leafUuid: 'old-answer-1',
        explicit: true,
        timestamp: 1,
      },
    ]);
    await expectFullParity(fixture.filePath);
  });

  // 【補足】テスト名の意味: 「交互に現れる compact の確定（commit）は境界の UUID ごとに独立して追跡し、
  // 1 つの 'pending'（未確定）枠で上書きしてはいけない」。確定済み境界 committed と未確定境界
  // uncommitted が混在しても、確定済みの方を境界として選ぶことを確認する。
  it('交错 compact 提交按边界 UUID 独立追踪，不能单槽 pending 覆盖', async () => {
    const fixture = await ordinaryCompact();
    const full = await new TranscriptRepository().resolveSession(
      fixture.filePath,
      { sessionId },
    );
    const base = full!.chain[0];
    await append(fixture.filePath, [
      { ...base, uuid: 'committed', logicalParentUuid: fixture.tail.uuid },
      { ...base, uuid: 'uncommitted', logicalParentUuid: 'committed' },
      { ...full!.chain[1], uuid: 'committed-summary', parentUuid: 'committed' },
      {
        type: 'active-leaf',
        sessionId,
        leafUuid: 'committed-summary',
        explicit: false,
        compactBoundaryUuid: 'committed',
        timestamp: 1,
      },
    ]);
    const bounded = await expectFullParity(fixture.filePath);
    expect(bounded.chain[0].uuid).toBe('committed');
    expect(bounded.retainedMessageCount).toBeLessThan(
      bounded.writerState.messageUuids.length,
    );
  });

  // 【補足】テスト名の意味: 「同じ UUID の境界が 2 回書かれ、早い方は確定済み・遅い方は未確定の場合、
  // 物理的なレコード（ファイル上の行）単位で切断点を選ぶ」。同じ UUID の後の版の内容
  // （'later uncommitted boundary'）が鎖の先頭に使われることも確認する。
  it('同 UUID 较早边界已提交、较晚未提交时按物理记录选择截点', async () => {
    const fixture = await ordinaryCompact();
    const full = await new TranscriptRepository().resolveSession(
      fixture.filePath,
      { sessionId },
    );
    const boundary = { ...full!.chain[0], uuid: 'repeated-boundary' };
    const summary = {
      ...full!.chain[1],
      uuid: 'repeated-summary',
      parentUuid: boundary.uuid,
    };
    await append(fixture.filePath, [
      boundary,
      summary,
      {
        type: 'active-leaf',
        sessionId,
        leafUuid: summary.uuid,
        explicit: false,
        compactBoundaryUuid: boundary.uuid,
        timestamp: 1,
      },
      { ...boundary, content: 'later uncommitted boundary' } as TranscriptMessage,
    ]);
    const bounded = await expectFullParity(fixture.filePath);
    expect(bounded.chain[0]).toMatchObject({
      uuid: boundary.uuid,
      content: 'later uncommitted boundary',
    });
    expect(bounded.retainedMessageCount).toBe(2);
  });

  // 【補足】テスト名の意味: 「切断点より前にある同じ UUID の確定記録が、尾部で順序番号（order）が
  // 振り直されたせいで、切断点より後の境界を確定済みと誤認させてはいけない」。
  // ファイルの途中に境界＋確定記録を挿入し、末尾に同 UUID の境界を再追記して確認する。
  it('截点前的同 UUID 提交不能因尾段 order 重置而提交截点后的边界', async () => {
    const fixture = await ordinaryCompact();
    const repository = new TranscriptRepository();
    const full = await repository.resolveSession(fixture.filePath, { sessionId });
    const boundary = { ...full!.chain[0], uuid: 'pre-cut-boundary' };
    const offset = full!.index.entriesInFileOrder.find(
      ({ entry }) => 'uuid' in entry && entry.uuid === fixture.boundary.uuid,
    )!.byteOffset;
    const content = await fs.readFile(fixture.filePath);
    const records: Entry[] = [
      boundary,
      {
        type: 'active-leaf',
        sessionId,
        leafUuid: boundary.uuid,
        explicit: false,
        compactBoundaryUuid: boundary.uuid,
        timestamp: 1,
      },
    ];
    await fs.writeFile(fixture.filePath, Buffer.concat([
      content.subarray(0, offset),
      Buffer.from(records.map((entry) => `${JSON.stringify(entry)}\n`).join('')),
      content.subarray(offset),
    ]));
    await append(fixture.filePath, [boundary]);
    const bounded = await expectFullParity(fixture.filePath);
    expect(bounded.chain[0].uuid).toBe(fixture.boundary.uuid);
  });

  // 【補足】テスト名の意味: 「明示的な空の leaf（leafUuid: null、ユーザーが全部巻き戻した状態）は、
  // 正当な空の会話として保持するが、Writer 用のファイル全体の UUID は失わない」。
  it('显式空 leaf 保留合法空链但不丢 Writer 全历史 UUID', async () => {
    const fixture = await ordinaryCompact();
    await append(fixture.filePath, [
      {
        type: 'active-leaf',
        sessionId,
        leafUuid: null,
        explicit: true,
        timestamp: 1,
      },
    ]);
    const bounded = await expectFullParity(fixture.filePath);
    expect(bounded.messages).toEqual([]);
    expect(bounded.writerState.mainParentUuid).toBeNull();
    expect(bounded.writerState.messageUuids).toContain('old-0');
  });

  // 【補足】テスト名の意味: 「未完了の tool_use（結果が無いツール呼び出し）は実行時のメッセージからは
  // 除外されるが、Writer の親（mainParentUuid）は永続化された鎖（tool_use を含む）から取る」。
  // 実行時の末尾（runtimeTailUuid）と書き込み時の親が異なる値になることを確認する。
  it('未完成 tool_use 被运行态过滤，但 Writer parent 仍来自持久化链', async () => {
    const fixture = await ordinaryCompact();
    const full = await new TranscriptRepository().resolveSession(
      fixture.filePath,
      { sessionId },
    );
    const tool = assistant('pending-tool');
    tool.message.stop_reason = 'tool_use';
    tool.message.content = [
      { type: 'tool_use', id: 'unresolved', name: 'test', input: {} },
    ];
    await append(fixture.filePath, [
      {
        ...full!.chain.at(-1)!,
        ...tool,
        parentUuid: fixture.tail.uuid,
      },
      {
        type: 'active-leaf',
        sessionId,
        leafUuid: tool.uuid,
        explicit: false,
        timestamp: 1,
      },
    ]);
    const bounded = await expectFullParity(fixture.filePath);
    expect(bounded.runtimeTailUuid).toBe(fixture.tail.uuid);
    expect(bounded.writerState.mainParentUuid).toBe(tool.uuid);
  });

  // 【補足】テスト名の意味: 「尾部の中で UUID が重複したら、内容は最後のものを採用し、
  // 順序はファイル全体で最初に現れた位置を保つ」。
  it('尾段内部重复 UUID 保留最后内容和全文件首次插入顺序', async () => {
    const fixture = await ordinaryCompact();
    const full = await new TranscriptRepository().resolveSession(
      fixture.filePath,
      { sessionId },
    );
    await append(fixture.filePath, [
      {
        ...full!.chain.at(-1)!,
        message: assistant(fixture.tail.uuid, 'updated answer').message,
      } as TranscriptMessage,
    ]);
    const bounded = await expectFullParity(fixture.filePath);
    expect(bounded.messages.at(-1)).toMatchObject({
      uuid: fixture.tail.uuid,
      message: {
        content: [{ type: 'text', text: 'updated answer', citations: null }],
      },
    });
    expect(bounded.writerState.messageUuids.at(-1)).toBe(fixture.tail.uuid);
  });

  // 【補足】テスト名の意味: 「ファイル履歴スナップショットの最終版が切断点より後で更新された場合はそれが優先され、
  // 古いスナップショットを読み直さない」（version 2 の更新版が結果に入ることを確認）。
  it('快照最终版本在截点后更新时胜出，不重新选读旧快照', async () => {
    const fixture = await ordinaryCompact(undefined, undefined, true);
    const timestamp = new Date('2026-02-01');
    await append(fixture.filePath, [
      {
        type: 'file-history-snapshot',
        messageId: fixture.tail.uuid,
        isSnapshotUpdate: true,
        snapshot: {
          messageId: fixture.tail.uuid,
          timestamp,
          cwd,
          trackedFileBackups: {
            'file.txt': {
              backupFileName: 'backup',
              version: 2,
              backupTime: timestamp,
            },
          },
        },
      },
    ]);
    const bounded = await expectFullParity(fixture.filePath);
    expect(
      bounded.fileHistorySnapshots[0].trackedFileBackups['file.txt'].version,
    ).toBe(2);
  });

  // 【補足】テスト名の意味: 「暗黙の compact 確定記録のセッション ID が一致しない場合は高速経路を使わない」。
  // 予算内に収まらないので 'unsafe' で失敗する。
  it('隐式 compact commit 的 session 不匹配时不采用快路径', async () => {
    const fixture = await ordinaryCompact();
    await append(fixture.filePath, [
      {
        type: 'active-leaf',
        sessionId: 'other-session',
        leafUuid: fixture.tail.uuid,
        explicit: false,
        compactBoundaryUuid: fixture.boundary.uuid,
        timestamp: 1,
      },
    ]);
    await expect(
      read(fixture.filePath, { maxRetainedBytes: 64 * 1024 }),
    ).rejects.toMatchObject({ reason: 'unsafe' });
  });

  // 【補足】テスト名の意味: 「指定したセッション ID が投影可能な鎖と一致しない場合、呼び出し元の指定を
  // 無視して別のセッションを返したりしない」（'unsafe' で失敗する）。
  it('指定 session 与可投影链不匹配时不会忽略调用方选择', async () => {
    const fixture = await ordinaryCompact(32, 2);
    const attempt = await beginResumeRead();
    try {
      await expect(
        new TranscriptRepository().readForResume(fixture.filePath, {
          sessionId: 'different-selection',
          attempt,
        }),
      ).rejects.toMatchObject({ reason: 'unsafe' });
    } finally {
      attempt.finish();
    }
  });

  // 【補足】テスト名の意味: 「Repository は再開用の予算を構造パスにも適用し、上限を超えたら結果を返さない」。
  it('Repository 将恢复预算接入结构扫描，超限不发布结果', async () => {
    const fixture = await ordinaryCompact(1024, 2);
    await expect(
      read(fixture.filePath, { maxStructureBytes: 128 }),
    ).rejects.toMatchObject({
      name: 'ResumeReadError',
      reason: 'budget',
    });
  });

  // 【補足】テスト名の意味: 「ネスト要素数を構造エントリ数の予算に二重計上しない。ネストの多い履歴でも
  // 他の予算内なら再開できる」。過去のバグ（下のコメント参照）の回帰テスト。
  it('嵌套项不重复计入结构条目预算，嵌套密集历史在其余预算内可恢复', async () => {
    const filePath = await tempFile();
    const messages = 120;
    // 单条 147 个 text 块的 assistant 记录经 countResumeEntryItems 计 605 个
    // 嵌套项（解码补齐 parentUuid/isSidechain 后）。
    // （訳）text ブロックを 147 個持つ assistant レコード 1 件は、countResumeEntryItems で 605 個の
    // ネスト要素と数えられる（デコード時に parentUuid / isSidechain を補った後の値）。
    const blockCount = 147;
    const nestedPerEntry = 605;
    const nestedTotal = messages * nestedPerEntry;
    for (let index = 0; index < messages; index++) {
      const content = Array.from({ length: blockCount }, (_, block) => ({
        type: 'text' as const,
        text: `content-${index}-${block}`,
        citations: null,
      }));
      const entry: Entry = {
        ...assistant(`nested-${index}`),
        parentUuid: index === 0 ? null : `nested-${index - 1}`,
        isSidechain: false,
        cwd,
        sessionId,
        userType: 'external',
        version: 'test',
      };
      entry.message.content = content;
      await append(filePath, [entry]);
    }
    // 修复前：retain 阶段按 1 + nested 计数，120 条消息的结构条目为
    // 72,600，超过 maxStructureEntries=50_000 而硬失败；嵌套项 72,600 未超
    // maxNestedItems，其余预算均满足。修复后结构条目按物理记录计数，
    // 120 条在预算内恢复成功。
    // （訳）修正前: retain 段階で「1 + ネスト数」で数えていたため、120 件のメッセージで構造エントリ数が
    // 72,600 になり maxStructureEntries=50_000 を超えて失敗していた。ネスト要素数 72,600 は
    // maxNestedItems を超えておらず、他の予算もすべて満たしていた。修正後は構造エントリを
    // 物理レコード単位で数えるため、120 件は予算内で再開に成功する。
    const attempt = await beginResumeRead({
      limits: {
        maxStructureEntries: 50_000,
        maxNestedItems: nestedTotal + messages,
        maxNestedItemsPerEntry: nestedPerEntry + 1,
        maxRetainedEntries: messages,
        maxRetainedBytes: 64 * 1024 ** 2,
        maxStructureBytes: 64 * 1024 ** 2,
      },
    });
    try {
      const repository = new TranscriptRepository();
      const result = await repository.readForResume(filePath, {
        sessionId,
        attempt,
      });
      expect(result).not.toBeNull();
      expect(result!.chain).toHaveLength(messages);
      expect(attempt.stats.structureEntries).toBeLessThanOrEqual(
        50_000,
      );
      expect(attempt.stats.nestedItems).toBeLessThanOrEqual(
        nestedTotal + messages,
      );
    } finally {
      attempt.finish();
    }
  });

  // 【補足】テスト名の意味: 「読み込み中に中断されたら、遅れて完成した結果を返さず、リース（読み込み枠）は
  // 後続の読み込みで使える」。consume の visitor を包んで、1 行処理するごとに中断する。
  it('读取中取消不发布迟到结果，名额可用于后续读取', async () => {
    const fixture = await ordinaryCompact(1024, 2);
    const controller = new AbortController();
    const scanner = new EntryScanner({ chunkBytes: 256 });
    const consume = scanner.consume.bind(scanner);
    vi.spyOn(scanner, 'consume').mockImplementation(
      (filePath, visitor, options) =>
        consume(
          filePath,
          async (line) => {
            await visitor(line);
            controller.abort();
          },
          options,
        ),
    );
    const attempt = await beginResumeRead({ signal: controller.signal });
    try {
      await expect(
        new TranscriptRepository({ scanner }).readForResume(fixture.filePath, {
          sessionId,
          attempt,
        }),
      ).rejects.toMatchObject({ reason: 'cancelled' });
    } finally {
      attempt.finish();
    }
    expect((await read(fixture.filePath)).result).not.toBeNull();
  });

  // 【補足】テスト名の意味: 「実パスのファイルが置き換えられた場合（%s）: 1 回だけの変化なら読み直して成功し、
  // 変化し続ける場合は有限回で拒否する」。consume の直後に別ファイルを rename で上書きし、
  // inode が変わる状況（エディタの保存や別プロセスによる書き換え）を作る。
  //   - 'once'  : 1 回だけ置換 → スナップショット再試行 1 回で成功し、置換後のタイトルが反映される
  //   - 'always': 毎回置換 → 再試行は 1 回までなので 'snapshot' で失敗する
  it.each(['once', 'always'] as const)(
    '真实路径替换 %s：一次变化重读成功，持续变化有限拒绝',
    async (scenario) => {
      const fixture = await ordinaryCompact(32, 2);
      const content = await fs.readFile(fixture.filePath);
      const scanner = new EntryScanner();
      const consume = scanner.consume.bind(scanner);
      let replacements = 0;
      vi.spyOn(scanner, 'consume').mockImplementation(
        async (filePath, visitor, options) => {
          const snapshot = await consume(filePath, visitor, options);
          if (scenario === 'always' || replacements === 0) {
            const replacementPath = path.join(
              path.dirname(filePath), 'replacement.jsonl',
            );
            const title: Entry = {
              type: 'custom-title', sessionId, customTitle: 'replacement',
            };
            await fs.writeFile(replacementPath, Buffer.concat([
              content,
              Buffer.from(`${JSON.stringify(title)}\n`),
            ]));
            await fs.rename(replacementPath, filePath);
            replacements++;
          }
          return snapshot;
        },
      );
      const attempt = await beginResumeRead();
      try {
        const reading = new TranscriptRepository({ scanner }).readForResume(
          fixture.filePath,
          { sessionId, attempt },
        );
        if (scenario === 'once') {
          const result = await reading;
          const full = await new TranscriptRepository().resolveSession(
            fixture.filePath, { sessionId },
          );
          expect(result!.messages).toEqual(full!.messages);
          expect(result!.writerState).toEqual(
            new TranscriptRepository().createResumeReadState(full!, sessionId).writerState,
          );
          expect(result!.metadata.customTitles.get(sessionId)).toBe('replacement');
        } else {
          await expect(reading).rejects.toMatchObject({ reason: 'snapshot' });
          expect(replacements).toBe(2);
        }
        expect(attempt.stats.snapshotRetries).toBe(1);
      } finally {
        attempt.finish();
      }
      expect((await read(fixture.filePath)).result).not.toBeNull();
    },
  );

  // 【補足】テスト名の意味: 「開いたファイルディスクリプタ（descriptor）の中身が変わり続ける場合も、
  // 2 つの段階（構造パスと本文パス）のスナップショットを混ぜて使ってはいけない」。
  // 毎回改行を追記してサイズを変え、'snapshot' で失敗することを確認する。
  it('原 descriptor 内容持续变化时也不能混用两个阶段的 snapshot', async () => {
    const fixture = await ordinaryCompact(32, 2);
    const scanner = new EntryScanner();
    const consume = scanner.consume.bind(scanner);
    vi.spyOn(scanner, 'consume').mockImplementation(
      async (filePath, visitor, options) => {
        const snapshot = await consume(filePath, visitor, options);
        await fs.appendFile(filePath, '\n');
        return snapshot;
      },
    );
    const attempt = await beginResumeRead();
    try {
      await expect(
        new TranscriptRepository({ scanner }).readForResume(fixture.filePath, {
          sessionId,
          attempt,
        }),
      ).rejects.toMatchObject({ reason: 'snapshot' });
      expect(attempt.stats.snapshotRetries).toBe(1);
    } finally {
      attempt.finish();
    }
  });

  // 【補足】テスト名の意味: 「同じサイズのままその場で書き換えられた場合も、スナップショット不一致として失敗し、
  // 2 段階の内容を混ぜない」。サイズが同じでも更新時刻（mtime）を未来にずらして変化を検出させる。
  it('同大小原地改写按 snapshot 失败，不混用两阶段内容', async () => {
    const fixture = await ordinaryCompact(32, 2);
    const scanner = new EntryScanner();
    const consume = scanner.consume.bind(scanner);
    vi.spyOn(scanner, 'consume').mockImplementation(
      async (filePath, visitor, options) => {
        const snapshot = await consume(filePath, visitor, options);
        const original = await fs.readFile(filePath);
        const rewritten = Buffer.from(original);
        const index = rewritten.indexOf(Buffer.from('old-0'));
        expect(index).toBeGreaterThanOrEqual(0);
        rewritten[index] = 'O'.charCodeAt(0);
        await fs.writeFile(filePath, rewritten);
        const future = new Date(Date.now() + 2_000);
        await fs.utimes(filePath, future, future);
        return snapshot;
      },
    );
    const attempt = await beginResumeRead();
    try {
      await expect(
        new TranscriptRepository({ scanner }).readForResume(fixture.filePath, {
          sessionId,
          attempt,
        }),
      ).rejects.toMatchObject({ reason: 'snapshot' });
      expect(attempt.stats.snapshotRetries).toBe(1);
    } finally {
      attempt.finish();
    }
  });

  // 【補足】テスト名の意味: 「compact 境界の parentUuid が null でない（境界より前とつながっている）場合は、
  // 尾部の高速経路を無効にする」。
  it('compact boundary 的 parentUuid 非空时禁用尾段快路径', async () => {
    const fixture = await ordinaryCompact(32, 2);
    const lines = (await fs.readFile(fixture.filePath, 'utf8'))
      .split('\n')
      .filter(Boolean);
    const rewritten = lines.map((line) => {
      const entry = JSON.parse(line) as Entry & { parentUuid?: string | null };
      if (entry.type === 'system' && entry.subtype === 'compact_boundary') {
        entry.parentUuid = 'old-answer-0';
      }
      return JSON.stringify(entry);
    });
    await fs.writeFile(fixture.filePath, `${rewritten.join('\n')}\n`);

    const bounded = await expectFullParity(fixture.filePath);
    // 快路径会裁掉截点前正文；退回受限全读时保留条数与全历史种子一致。
    // （訳）高速経路なら切断点より前の本文を切り捨てる。上限付き全体読み込みに戻った場合は、
    // 保持メッセージ数がファイル全体の UUID 数と一致する。
    expect(bounded.retainedMessageCount).toBe(
      bounded.writerState.messageUuids.length,
    );
  });

  // 【補足】テスト名の意味: 「compact を複数回行っても、最新の物理的なルート境界を起点に尾部の高速経路を使う」。
  // 2 回目の境界以降だけが保持され、1 回目の尾部（firstTail）は含まれないことを確認する。
  it('多次 compact 仍以最新物理根边界走尾段快路径', async () => {
    const filePath = await tempFile();
    const coordinator = new WriterCoordinator({ flushIntervalMs: 0 });
    const writer = new SessionTranscriptWriter({
      channel: await coordinator.acquire(filePath),
      sessionId,
      cwd,
      entrypoint: 'test',
    });
    const firstBoundary = createSystemMessage('compact_boundary', 'compacted-1');
    const firstSummary = createUserMessage('summary-1');
    firstSummary.isCompactSummary = true;
    const firstTail = assistant('tail-1');
    const between = createUserMessage('between compactions');
    between.uuid = 'between';
    const betweenAnswer = assistant('between-answer');
    const secondBoundary = createSystemMessage(
      'compact_boundary',
      'compacted-2',
    );
    const secondSummary = createUserMessage('summary-2');
    secondSummary.isCompactSummary = true;
    const secondTail = assistant('tail-2');
    try {
      for (let index = 0; index < 6; index++) {
        const old = createUserMessage('old prompt');
        old.uuid = `old-${index}`;
        await writer.recordMessages(
          [old, assistant(`old-answer-${index}`, 'x'.repeat(1024 * 1024))],
          undefined,
          { immediate: true },
        );
      }
      await writer.recordMessages(
        [firstBoundary, firstSummary, firstTail],
        undefined,
        { immediate: true },
      );
      await writer.recordMessages([between, betweenAnswer], undefined, {
        immediate: true,
      });
      await writer.recordMessages(
        [secondBoundary, secondSummary, secondTail],
        undefined,
        { immediate: true },
      );
    } finally {
      await writer.close();
      await coordinator.close();
    }

    const bounded = await expectFullParity(filePath);
    expect(bounded.chain[0]).toMatchObject({
      uuid: secondBoundary.uuid,
      parentUuid: null,
      logicalParentUuid: betweenAnswer.uuid,
    });
    expect(bounded.retainedMessageCount).toBeLessThan(
      bounded.writerState.messageUuids.length,
    );
    const uuids = bounded.messages.map(({ uuid }) => uuid);
    expect(uuids).toEqual(
      expect.arrayContaining([secondSummary.uuid, secondTail.uuid]),
    );
    expect(uuids).not.toContain(firstTail.uuid);
  });
});
