/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_OMNI_MEMORY_CONFIG,
  MediaMemoryRecallRejection,
  MediaMemoryRecallService,
  MediaMemoryService,
  MediaResourceRegistry,
  type MediaMemoryBinding,
  type MediaMemoryRecallRequest,
} from './index.js';
import type { NormalizedOmniMemoryRecall } from './config.js';

// 【補足】このファイルの役割:
// media-memory/recall.ts の MediaMemoryRecallService（メディアメモリの「読み出し側」）のテスト。
// モデル（active モード: omni/recall-media-memory-tool.ts）またはサイドクエリ
// （sideQuery モード: omni/memory-side-query.ts）がメディアハンドルを指定すると、
// そのメディアについて既に分かっていること（技術メタデータ、文字起こし等の結果、
// 派生メディア、実行記録）を予算（件数・文字数）内で返し、未処理の部分は
// gaps（欠落）として報告する。
// テストでは MediaMemoryService で実際にグラフを書き込み（認識 → 縮小 → 文字起こし）、
// MediaResourceRegistry でハンドルを発行してから recall を呼ぶ。
// 検証観点: リクエスト検証（発行していないハンドルの拒否）、グラフ全体の想起、
// 種類・役割での絞り込みと検索語による並べ替え、予算、gaps と次の処理の提案など。

let root: string;
let moviePath: string;
let clock: number;
let service: TestMediaMemoryService;
let registry: MediaResourceRegistry;

// 【補足】時刻を固定・単調増加にしたテスト用サービス（「新しい順」の並びを決定的にする）。
class TestMediaMemoryService extends MediaMemoryService {
  protected override now(): string {
    return new Date(clock++).toISOString();
  }
}

const SHA_MOVIE = 'a'.repeat(64);
const SHA_MOVIE_V2 = 'b'.repeat(64);
const SHA_DEGRADED = 'c'.repeat(64);
const SHA_TRANSCRIPT = 'd'.repeat(64);
const SHA_AUDIO = 'e'.repeat(64);

// 【補足】各テストで新しいメモリ保存先・レジストリと、実在する偽の動画ファイルを用意する
// （recall はソースファイルが今も存在し同じ内容かを確認するため実ファイルが必要）。
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'omni-memory-recall-'));
  clock = 1_754_870_400_000;
  service = new TestMediaMemoryService(root);
  registry = new MediaResourceRegistry();
  moviePath = path.join(root, 'src', 'breaking-surface.mkv');
  await fs.mkdir(path.dirname(moviePath), { recursive: true });
  await fs.writeFile(moviePath, 'movie-bytes');
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

// 【補足】既定の recall 設定に上書きを適用したものを返す。kinds 配列はコピーして、
// 既定値オブジェクトを共有・汚染しないようにしている。
function recallConfig(
  overrides?: Partial<NormalizedOmniMemoryRecall>,
): NormalizedOmniMemoryRecall {
  return {
    ...DEFAULT_OMNI_MEMORY_CONFIG.recall,
    kinds: [...DEFAULT_OMNI_MEMORY_CONFIG.recall.kinds],
    ...overrides,
  };
}

// 【補足】`ConstructorParameters<typeof X>[3]` はコンストラクタ第 4 引数の型
// （ここでは advisor などのオプション）を取り出す TypeScript の組み込み型。
function recallService(
  config = recallConfig(),
  options?: ConstructorParameters<typeof MediaMemoryRecallService>[3],
): MediaMemoryRecallService {
  return new MediaMemoryRecallService(root, config, registry, options);
}

// 【補足】動画ファイルの認識を記録し、ファイル・バージョンの組（binding）を返す。
async function recognizeMovie(sha256 = SHA_MOVIE): Promise<MediaMemoryBinding> {
  const commit = await service.recordFileRecognized({
    fileRef: moviePath,
    sha256,
    mediaType: 'video',
    metadata: { durationMs: 4_860_000, width: 1920, height: 1080 },
    sizeBytes: 123_456_789,
    mimeType: 'video/x-matroska',
    origin: 'user',
    source: { protocol: 'local', locator: 'breaking-surface.mkv' },
    recognition: {
      ingestionConfigHash: 'ingest-hash',
      detectorVersion: 'omni-sniff-ffprobe/1',
      probeStatus: 'complete',
    },
  });
  expect(commit).toBeDefined();
  return commit!;
}

/** Write a fake managed object and return its absolute path. （偽の管理オブジェクトを書き込み、その絶対パスを返す） */
async function writeObject(name: string): Promise<string> {
  const objectPath = path.join(root, 'objects', name);
  await fs.mkdir(path.dirname(objectPath), { recursive: true });
  await fs.writeFile(objectPath, `bytes-of-${name}`);
  return objectPath;
}

// 【補足】「動画を 480p に縮小する固定ポリシーが成功した」ことを記録し、
// 派生動画のパスとその binding を返す。
async function commitDegrade(source: MediaMemoryBinding): Promise<{
  degradedPath: string;
  binding: MediaMemoryBinding;
}> {
  const degradedPath = await writeObject('degraded.mp4');
  const commit = await service.commitPolicySucceeded({
    invocationId: 'inv-degrade',
    source,
    executionOrigin: {
      kind: 'fixed_policy',
      policyId: 'video-default',
      stage: 'preprocessing',
    },
    toolName: 'omni_degrade_video',
    toolVersion: '1',
    finalArguments: { height: 480 },
    omniConfigHash: 'hash-degrade',
    startedAt: '2026-08-11T00:00:00.000Z',
    completedAt: '2026-08-11T00:00:05.000Z',
    outputs: [
      {
        kind: 'media',
        objectPath: degradedPath,
        sha256: SHA_DEGRADED,
        mediaType: 'video',
        metadata: { durationMs: 4_860_000, width: 854, height: 480 },
        sizeBytes: 1_000_000,
        mimeType: 'video/mp4',
        role: 'degraded',
        disclosure: 'downscaled to 480p',
      },
    ],
  });
  expect(commit).toBeDefined();
  return { degradedPath, binding: commit!.mediaBindings.get(SHA_DEGRADED)! };
}

// 【補足】モデルが omni_transcribe ツールで文字起こしした結果（テキスト出力）を記録する。
async function commitTranscript(
  source: MediaMemoryBinding,
  text = 'Two divers surface at dawn near the wreck.',
): Promise<void> {
  const objectPath = await writeObject('transcript.txt');
  const commit = await service.commitPolicySucceeded({
    invocationId: 'inv-transcribe',
    source,
    executionOrigin: { kind: 'model' },
    toolName: 'omni_transcribe',
    finalArguments: { language: 'auto' },
    omniConfigHash: 'hash-transcribe',
    startedAt: '2026-08-11T00:01:00.000Z',
    completedAt: '2026-08-11T00:01:30.000Z',
    outputs: [
      {
        kind: 'text',
        objectPath,
        sha256: SHA_TRANSCRIPT,
        mimeType: 'text/plain',
        text,
        sizeBytes: text.length,
        role: 'transcript',
      },
    ],
  });
  expect(commit).toBeDefined();
}

// 【補足】元動画をレジストリに登録し、モデルに見せるハンドル（resourceId）を返す。
function bindSource(source: MediaMemoryBinding): string {
  return registry.bind({
    ...source,
    fileRef: moviePath,
    mediaType: 'video',
  }).resourceId;
}

// 【補足】sideQuery 部分だけを上書きした recall 設定を作る。
// `NormalizedOmniMemoryRecall['sideQuery']` はプロパティの型を取り出すインデックスアクセス型。
function sideQueryConfig(
  overrides: Partial<NormalizedOmniMemoryRecall['sideQuery']>,
): NormalizedOmniMemoryRecall {
  return recallConfig({
    sideQuery: { ...DEFAULT_OMNI_MEMORY_CONFIG.recall.sideQuery, ...overrides },
  });
}

/** Recognizes the movie, commits `steps` in order, then binds a handle. （動画を認識し、`steps` を順にコミットしてからハンドルを発行する） */
// 【補足】steps の順序で記録時刻が決まるので、「新しい順」の並びを制御するのにも使う。
async function boundMovie(
  steps: Array<'degrade' | 'transcript'> = ['degrade', 'transcript'],
  transcriptText?: string,
) {
  const source = await recognizeMovie();
  let degradedPath = '';
  for (const step of steps) {
    if (step === 'degrade') ({ degradedPath } = await commitDegrade(source));
    else await commitTranscript(source, transcriptText);
  }
  return { source, resourceId: bindSource(source), degradedPath };
}

/** Recalls one resource with query 'q' unless `request` overrides it. （1 つのリソースを、`request` で上書きしない限りクエリ 'q' で想起する） */
function recallOne(
  resourceId: string,
  request: Partial<MediaMemoryRecallRequest> = {},
  svc = recallService(),
) {
  return svc.recall({ resourceIds: [resourceId], query: 'q', ...request });
}

// 【補足】以下は期待値を組み立てる小さなヘルパー:
// - currentFile: 結果の files に入る「現在のバージョン」の情報
// - allChannelsGap: 全チャネルが未処理であることを示す gap
// - transcribeAdvice / transcribeAdvisor: 「音声が未文字起こしなら omni_transcribe を
//   実行せよ」と次の処理（nextPolicyActions）を提案する advisor の偽物
const currentFile = (source: MediaMemoryBinding) => ({
  fileId: source.fileId,
  fileVersionId: source.fileVersionId,
  current: true,
  mediaType: 'video',
});

const allChannelsGap = (reason: string) => ({
  scope: {},
  channels: ['visual', 'acoustic', 'speech_text'],
  reason,
});

const transcribeAdvice = (resourceId: string) => ({
  toolName: 'omni_transcribe',
  resourceId,
  arguments: {},
  reason: 'speech has not been transcribed',
});

const transcribeAdvisor: ConstructorParameters<
  typeof MediaMemoryRecallService
>[3] = {
  advise: ({ resourceId, gap }) =>
    gap.reason === 'not_processed' && gap.channels.includes('speech_text')
      ? [transcribeAdvice(resourceId)]
      : [],
};

describe('MediaMemoryRecallService — request validation', () => {
  // 【補足】正当なハンドルと一緒に未知の識別子を混ぜても、リクエスト全体を拒否する
  // （一部だけ答えるのではなく、推測したハンドルを探る行為を明確に失敗させる）。
  async function expectStrangerRejected(stranger: string) {
    const { resourceId } = await boundMovie([]);
    await expect(
      recallService().recall({
        resourceIds: [resourceId, stranger],
        query: 'anything',
      }),
    ).rejects.toThrow(/matches no media delivered this session/);
  }

  // 【補足】以下 3 つ: 空のリクエスト・未発行のハンドル・登録されていないパスは
  // いずれも MediaMemoryRecallRejection で拒否される。
  it('rejects an empty request outright', async () => {
    await expect(
      recallService().recall({ resourceIds: [], query: 'anything' }),
    ).rejects.toThrow(MediaMemoryRecallRejection);
  });

  it('rejects the whole request on a handle this session never issued', async () => {
    await expectStrangerRejected('media-9-deadbeef');
  });

  it('resolves the ABSOLUTE PATH shown for a model-visible local source', async () => {
    // A local file the model read is annotated with its path, not a handle;
    // recall must reverse that path to the session binding
    // (resolveByFileRef) and recall exactly as the handle would, not reject
    // it as unknown.
    // モデルが読んだローカルファイルには、ハンドルではなくパスが注記される。
    // 想起はそのパスをセッションのバインディングに逆引きし（resolveByFileRef）、
    // 未知として拒否せずに、ハンドルを使った場合とまったく同じように想起しなければならない。
    const { source } = await boundMovie(); // binds fileRef === moviePath （fileRef が moviePath で登録される）

    const result = await recallOne(moviePath, {
      query: 'what happens in the movie',
    });

    expect(result.status).toBe('hit');
    expect(result.files).toEqual([currentFile(source)]);
  });

  it('deduplicates a handle and the path form of the same resource', async () => {
    // The handle and the path resolve to ONE binding. `result.files`
    // collapses by version anyway (a per-version map), so the dedup is
    // asserted on the per-BINDING outputs (gaps and the advice derived from
    // them), which WOULD duplicate if resolveBindings kept both identifiers.
    // Degrade only: leaves a speech_text gap on this resource.
    //
    // 日本語
    // ハンドルとパスは「1 つの」バインディングに解決される。`result.files` はどのみち
    // バージョン単位でまとめられる（バージョンごとのマップ）ので、重複排除は
    // バインディング単位の出力（gap とそこから導かれる提案）で確認する。
    // resolveBindings が両方の識別子を保持していたら、これらは重複するはず。
    // 縮小だけ実行: このリソースには speech_text の gap が残る。
    const { source, resourceId } = await boundMovie(['degrade']);

    const result = await recallService(
      recallConfig(),
      transcribeAdvisor,
    ).recall({
      resourceIds: [resourceId, moviePath],
      query: 'what happens in the movie',
    });

    expect(result.files).toEqual([currentFile(source)]);
    // One binding → one gap and one advice, not two of each.
    // バインディング 1 つ → gap 1 つと提案 1 つ（それぞれ 2 つではない）。
    expect(result.gaps).toHaveLength(1);
    expect(result.nextPolicyActions).toEqual([transcribeAdvice(resourceId)]);
  });

  it('still rejects an identifier that is neither a handle nor a bound path', async () => {
    await expectStrangerRejected('/not/a/bound/path.mkv');
  });
});

describe('MediaMemoryRecallService — full graph recall', () => {
  // 【補足】縮小と文字起こしを済ませた動画を想起すると、4 種類のエントリが返る:
  // metadata（技術メタデータ）、policy_result（文字起こし本文）、derived_media
  // （縮小動画。新しいハンドルが発行される）、execution（実行記録 × 2）。
  // すべて処理済みなので gaps は空、status は 'hit'。結果に実ファイルのパス
  // （root 配下）が一切含まれないことも確認する（パスはモデルに漏らさない）。
  it('returns metadata, outputs, and executions of the current version graph', async () => {
    const { source, resourceId } = await boundMovie();

    const result = await recallOne(resourceId, {
      query: 'what happens in the movie',
    });

    expect(result.status).toBe('hit');
    expect(result.gaps).toEqual([]);
    expect(result.files).toEqual([currentFile(source)]);

    const byKind = new Map(result.entries.map((e) => [e.kind, e]));
    expect([...byKind.keys()].sort()).toEqual([
      'derived_media',
      'execution',
      'metadata',
      'policy_result',
    ]);
    expect(result.entries).toHaveLength(5); // 2 executions （execution エントリが 2 つあるので計 5）

    const metadata = byKind.get('metadata')!;
    expect(metadata.content).toContain('"width":1920');
    expect(metadata.channels).toEqual(['technical_metadata']);
    expect(metadata.provenance.omniConfigHash).toBe('ingest-hash');

    const transcript = byKind.get('policy_result')!;
    expect(transcript.role).toBe('transcript');
    expect(transcript.content).toContain('surface at dawn');
    expect(transcript.channels).toEqual(['speech_text']);
    expect(transcript.evidenceRefs[0].fileVersionId).toBe(source.fileVersionId);
    expect(transcript.evidenceRefs[0].executionId).toBeDefined();
    expect(transcript.provenance.toolName).toBe('omni_transcribe');

    const derived = byKind.get('derived_media')!;
    expect(derived.disclosure).toBe('downscaled to 480p');
    expect(derived.provenance.policyId).toBe('video-default');
    expect(derived.provenance.stage).toBe('preprocessing');
    // A fresh session handle was bound for the derived artifact and never
    // leaks a path.
    // 派生成果物には新しいセッションハンドルが発行され、パスが漏れることはない。
    expect(derived.resourceId).toBeDefined();
    const bound = registry.resolve(derived.resourceId!);
    expect(bound?.fileVersionId).toBeDefined();
    expect(JSON.stringify(result)).not.toContain(root);
  });

  // 【補足】動画 → 抽出音声 → 文字起こし のように、中間の派生物にぶら下がった
  // エントリも元動画の想起で辿れること。
  it('reaches entries parented on intermediate derivatives (audio → transcript chain)', async () => {
    const source = await recognizeMovie();
    const audioPath = await writeObject('audio.m4a');
    const audioCommit = await service.commitPolicySucceeded({
      invocationId: 'inv-extract',
      source,
      executionOrigin: {
        kind: 'fixed_policy',
        policyId: 'video-default',
        stage: 'preprocessing',
      },
      toolName: 'omni_extract_audio',
      finalArguments: {},
      omniConfigHash: 'hash-extract',
      startedAt: '2026-08-11T00:00:00.000Z',
      completedAt: '2026-08-11T00:00:02.000Z',
      outputs: [
        {
          kind: 'media',
          objectPath: audioPath,
          sha256: SHA_AUDIO,
          mediaType: 'audio',
          metadata: { durationMs: 4_860_000 },
          sizeBytes: 5_000_000,
          mimeType: 'audio/mp4',
          role: 'extracted_audio',
        },
      ],
    });
    await commitTranscript(audioCommit!.mediaBindings.get(SHA_AUDIO)!);
    const resourceId = bindSource(source);

    const result = await recallOne(resourceId, {
      query: 'transcript',
      kinds: ['policy_result'],
    });

    expect(result.entries).toHaveLength(1);
    expect(result.entries[0].role).toBe('transcript');
    // Evidence points at the audio derivative it was transcribed from.
    // 根拠（evidence）は文字起こし元の音声派生物を指す（元動画ではない）。
    expect(result.entries[0].evidenceRefs[0].fileVersionId).not.toBe(
      source.fileVersionId,
    );
  });
});

// 【補足】リクエストによる絞り込み（kinds: エントリの種類、roles: 出力の役割）、
// 件数上限、検索語（query）による関連度順の並べ替え、本文長の上限を検証する。
describe('MediaMemoryRecallService — filters, limit, ranking', () => {
  it('narrows by kinds and roles', async () => {
    const { resourceId } = await boundMovie();
    const svc = recallService();

    const kindsOnly = await recallOne(
      resourceId,
      { kinds: ['derived_media'] },
      svc,
    );
    expect(kindsOnly.entries.map((e) => e.kind)).toEqual(['derived_media']);

    const rolesOnly = await recallOne(
      resourceId,
      { roles: ['transcript'] },
      svc,
    );
    expect(rolesOnly.entries.map((e) => e.role)).toEqual(['transcript']);
  });

  // 【補足】query の語と内容が重なるエントリを上位に並べ、limit 件で打ち切る。
  it('ranks query-relevant entries first and applies the entry budget', async () => {
    const { resourceId } = await boundMovie(
      ['degrade', 'transcript'],
      'The captain reads the tide tables.',
    );

    const result = await recallOne(resourceId, {
      query: 'tide tables transcript',
      limit: 2,
    });

    expect(result.entries).toHaveLength(2);
    expect(result.entries[0].role).toBe('transcript');
  });

  it('ranks a Chinese query by partial phrase overlap', async () => {
    // Chinese has no separators, so splitting on them gave ONE token per
    // phrase scored by whole-substring containment: unless an entry repeated
    // the exact phrasing, every candidate scored zero and ordering collapsed
    // to newest-first. The transcript is the OLDEST entry, ranked last then.
    // 中国語には区切り（空白）が無いので、区切りで分割すると語句全体が 1 トークンになり、
    // 部分文字列として丸ごと含まれるかで採点されていた。エントリがまったく同じ言い回しを
    // 繰り返していない限り全候補が 0 点になり、並びは新しい順に崩れていた。
    // ここで文字起こしは「最も古い」エントリなので、その場合は最下位になってしまう。
    const { resourceId } = await boundMovie(
      ['transcript', 'degrade'],
      '机器人独自走在海滩上，梦见了狗。',
    );

    const result = await recallOne(resourceId, {
      // Not a substring of the transcript — overlapping in phrasing only.
      // 文字起こしの部分文字列ではない — 言い回しが部分的に重なるだけ。
      query: '机器人在海滩梦见什么',
    });

    expect(result.entries[0].role).toBe('transcript');
  });

  // 【補足】リクエストの limit が大きくても、設定の maxEntries（運用者の予算）が上限。
  // 以下 maxTextChars も同様に、1 エントリの本文長を設定値で切り詰める。
  it('caps request limit at the configured maxEntries', async () => {
    const { resourceId } = await boundMovie();

    const result = await recallOne(
      resourceId,
      { limit: 100 },
      recallService(recallConfig({ maxEntries: 3 })),
    );
    expect(result.entries).toHaveLength(3);
  });

  it('bounds entry content at maxTextChars', async () => {
    const { resourceId } = await boundMovie(['transcript'], 'x'.repeat(500));

    const result = await recallOne(
      resourceId,
      { roles: ['transcript'] },
      recallService(recallConfig({ maxTextChars: 40 })),
    );
    expect(result.entries[0].content).toHaveLength(40);
  });

  it('never cuts a surrogate pair in half at the maxTextChars boundary', async () => {
    // Emoji and CJK extension characters are two UTF-16 units each, so an
    // odd budget lands mid-pair: the common case for a transcript of a chat
    // recording, not an exotic one.
    // 絵文字や CJK 拡張文字は UTF-16 で 2 単位（サロゲートペア）なので、奇数の予算だと
    // ペアの途中で切れる。チャット録画の文字起こしではよくあることで、特殊な例ではない。
    const { resourceId } = await boundMovie(['transcript'], '🎬'.repeat(30));

    const result = await recallOne(
      resourceId,
      { roles: ['transcript'] },
      recallService(recallConfig({ maxTextChars: 41 })),
    );

    // A trailing lone surrogate is not text: it cannot round-trip through
    // UTF-8, so the recall payload handed to the model carries a replacement
    // character or an encoder error where a character used to be.
    // 末尾に孤立したサロゲートはテキストではない: UTF-8 との相互変換ができないので、
    // モデルに渡す想起結果では元の文字の位置に置換文字（�）が入るか、エンコードエラーになる。
    // 【補足】41 単位の予算 → 絵文字 20 個（40 単位）で止め、切り詰めフラグを立てる。
    expect(result.entries[0].content).toBe('🎬'.repeat(20));
    expect(result.entries[0].contentTruncated).toBe(true);
  });
});

// 【補足】ファイルの内容が変わった後は「現在のバージョン」の知識だけを使う方針
// （古い内容の文字起こしで今の動画について答えないため）。古いバージョンは
// files に current: false で一覧されるだけで、明示的に要求したときだけ中身を返す。
describe('MediaMemoryRecallService — current-version-first (§9.5)', () => {
  it('consults only the current version and hints at bound history', async () => {
    const { source, resourceId: staleResourceId } = await boundMovie();
    const fresh = await recognizeMovie(SHA_MOVIE_V2); // content changed on disk （ディスク上で内容が変わった）

    const result = await recallOne(staleResourceId);

    // Nothing processed for the new content yet → only its metadata comes
    // back, with an explicit not_processed gap and the stale version
    // listed as history.
    // 新しい内容はまだ何も処理されていない → 返るのはそのメタデータだけで、
    // 明示的な not_processed の gap が付き、古いバージョンは履歴として一覧される。
    expect(result.status).toBe('partial');
    expect(result.entries.map((e) => e.kind)).toEqual(['metadata']);
    expect(result.gaps).toEqual([allChannelsGap('not_processed')]);
    expect(result.files).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          fileVersionId: fresh.fileVersionId,
          current: true,
        }),
        expect.objectContaining({
          fileVersionId: source.fileVersionId,
          current: false,
        }),
      ]),
    );
  });

  // 【補足】includeHistoricalVersions: true を指定したときだけ、古いバージョンの
  // エントリ（ここでは文字起こし）も返す。
  it('returns historical entries when explicitly requested', async () => {
    const { resourceId: staleResourceId } = await boundMovie(['transcript']);
    await recognizeMovie(SHA_MOVIE_V2);

    const result = await recallOne(staleResourceId, {
      includeHistoricalVersions: true,
      roles: ['transcript'],
    });

    expect(result.entries.map((e) => e.role)).toEqual(['transcript']);
  });

  it('keeps gaps speaking for the current version when history is included', async () => {
    // The first content state was never processed; the file then changed on
    // disk and the NEW content got the full treatment.
    // 最初の内容は一度も処理されなかった。その後ディスク上でファイルが変わり、
    // 「新しい」内容には一通りの処理が施された。
    const stale = await recognizeMovie();
    const staleResourceId = bindSource(stale);
    const fresh = await recognizeMovie(SHA_MOVIE_V2);
    await commitDegrade(fresh); // visual + acoustic （visual と acoustic を網羅）
    await commitTranscript(fresh); // speech_text （speech_text を網羅）

    const result = await recallOne(staleResourceId, {
      includeHistoricalVersions: true,
    });

    // History widens what memory OFFERS — both content states are listed.
    // 履歴を含めると、メモリが「提供する」ものは広がる — 両方の内容状態が一覧される。
    expect(result.files.map((f) => f.fileVersionId).sort()).toEqual(
      [stale.fileVersionId, fresh.fileVersionId].sort(),
    );
    expect(result.entries.filter((e) => e.kind === 'metadata')).toHaveLength(2);
    // ...and never what memory OWES. Deriving gaps from the consulted set
    // would report a superseded version's untouched channels as holes in the
    // content that exists NOW, and the advisor would then hand the model
    // follow-up calls to re-derive work that is already complete.
    // …しかしメモリが「負っている（まだ足りない）」ものは決して広げない。参照した集合から
    // gap を導くと、置き換えられた古いバージョンの未処理チャネルを「今」存在する内容の
    // 穴として報告してしまい、advisor は既に完了した作業をやり直す追加呼び出しを
    // モデルに提案することになる。
    expect(result.gaps).toEqual([]);
    expect(result.status).toBe('hit');
  });
});

// 【補足】gaps は「元メディアのどのチャネル（visual / acoustic / speech_text）が
// まだ分かっていないか」とその理由（not_processed: 未処理、partial_coverage: 一部のみ、
// artifact_unavailable: ファイルが消えた）を表す。status は hit（全部ある）/
// partial（一部欠落）/ miss（何も無い）。
describe('MediaMemoryRecallService — gaps and availability', () => {
  it('never lets a request filter manufacture a gap', async () => {
    // Degrade covers visual + acoustic, the transcript speech_text.
    // 縮小で visual + acoustic、文字起こしで speech_text が網羅される。
    const { resourceId } = await boundMovie();
    const svc = recallService();

    const unfiltered = await recallOne(resourceId, {}, svc);
    expect(unfiltered.gaps).toEqual([]);

    // Gap truth is a property of the graph, not of the question. Deriving
    // it from the filtered entry set would report the transcript's channel
    // as never processed the moment a caller asked only for metadata, and
    // the advisor would then suggest re-transcribing a film that already
    // has a transcript, at full cost, on every narrowed recall.
    // gap が正しいかはグラフの性質であって、質問の性質ではない。絞り込み後の
    // エントリ集合から導くと、呼び出し側がメタデータだけを求めた瞬間に文字起こしの
    // チャネルを「未処理」と報告してしまう。すると advisor は、既に文字起こしのある
    // 映画を絞り込んだ想起のたびに、フルコストで再度文字起こしするよう提案してしまう。
    const kindsOnly = await recallOne(resourceId, { kinds: ['metadata'] }, svc);
    expect(kindsOnly.entries.map((e) => e.kind)).toEqual(['metadata']);
    expect(kindsOnly.gaps).toEqual([]);
    expect(kindsOnly.status).toBe('hit');

    // Even a filter that matches nothing at all leaves the gaps empty:
    // seeing nothing is not the same as nothing being there.
    // 何にも一致しないフィルターでも gap は空のまま: 「何も見えない」ことと
    // 「何も無い」ことは同じではない。
    const rolesOnly = await recallOne(resourceId, { roles: ['keyframe'] }, svc);
    expect(rolesOnly.entries).toEqual([]);
    expect(rolesOnly.gaps).toEqual([]);
  });

  it('reports unprocessed channels as gaps (partial status)', async () => {
    // visual+acoustic covered, no transcript
    // visual と acoustic は網羅済み、文字起こしは無し
    const { resourceId } = await boundMovie(['degrade']);

    const result = await recallOne(resourceId);

    expect(result.status).toBe('partial');
    expect(result.gaps).toEqual([
      { scope: {}, channels: ['speech_text'], reason: 'not_processed' },
    ]);
  });

  // 【補足】キーフレーム（間引いた静止画）しか無い場合、visual は「一部のみ」
  // （partial_coverage）、acoustic と speech_text は未処理として報告される。
  it('reports sampled-only coverage as partial_coverage', async () => {
    const source = await recognizeMovie();
    const keyframePath = await writeObject('keyframe.jpg');
    await service.commitPolicySucceeded({
      invocationId: 'inv-keyframes',
      source,
      executionOrigin: { kind: 'model' },
      toolName: 'omni_extract_keyframes',
      finalArguments: {},
      omniConfigHash: 'hash-keyframes',
      startedAt: '2026-08-11T00:00:00.000Z',
      completedAt: '2026-08-11T00:00:01.000Z',
      outputs: [
        {
          kind: 'media',
          objectPath: keyframePath,
          sha256: SHA_DEGRADED,
          mediaType: 'image',
          metadata: { width: 1920, height: 1080 },
          sizeBytes: 100_000,
          mimeType: 'image/jpeg',
          role: 'keyframe',
        },
      ],
    });
    const resourceId = bindSource(source);

    const result = await recallOne(resourceId);

    expect(result.gaps).toEqual(
      expect.arrayContaining([
        { scope: {}, channels: ['visual'], reason: 'partial_coverage' },
        {
          scope: {},
          channels: ['acoustic', 'speech_text'],
          reason: 'not_processed',
        },
      ]),
    );
  });

  // 【補足】元ファイルが削除されていれば、全チャネルを artifact_unavailable として
  // 報告する（記録された知識は返すが、追加処理はもうできないことを伝える）。
  it('flags a deleted source file as artifact_unavailable (D5)', async () => {
    const { resourceId } = await boundMovie();
    await fs.rm(moviePath);

    const result = await recallOne(resourceId);

    expect(result.status).toBe('partial');
    expect(result.gaps).toEqual([allChannelsGap('artifact_unavailable')]);
    // The memory itself is intact — entries still come back.
    // メモリ自体は無傷 — エントリは引き続き返る。
    expect(result.entries.length).toBeGreaterThan(0);
  });

  it('never emits sibling gaps or advice for a deleted source (C7)', async () => {
    // Only the audio track was ever extracted, so `visual` has no evidence:
    // the pre-fix code emitted `artifact_unavailable` AND a `not_processed`
    // sibling, and the advisor (which only filters `artifact_unavailable`)
    // then suggested keyframe extraction on a handle whose file is gone, a
    // guaranteed-to-fail turn.
    // 抽出されたのは音声トラックだけなので `visual` には根拠が無い。修正前のコードは
    // `artifact_unavailable` に加えて兄弟の `not_processed` gap も出していた。そのため
    // advisor（`artifact_unavailable` だけを除外する）が、ファイルが既に無いハンドルに
    // キーフレーム抽出を提案し、必ず失敗するターンを生んでいた。
    // 【注意: 実装との差異】コメントは「音声トラックだけが抽出された」とあるが、
    // テストの準備（boundMovie(['transcript'])）は文字起こしのみをコミットしている
    // （speech_text だけ根拠がある状態）。検証の趣旨は同じ。
    const { resourceId } = await boundMovie(['transcript']);
    await fs.rm(moviePath);

    const result = await recallOne(
      resourceId,
      {},
      recallService(recallConfig(), {
        advise: ({ resourceId: rid, gap }) =>
          gap.reason === 'artifact_unavailable'
            ? []
            : [
                {
                  toolName: 'omni_extract_keyframes',
                  resourceId: rid,
                  arguments: {},
                  reason: 'no visual evidence',
                },
              ],
      }),
    );

    expect(result.gaps).toEqual([allChannelsGap('artifact_unavailable')]);
    // Nothing can be gathered from a deleted file — no advice at all.
    // 削除されたファイルからは何も得られない — 提案は一切しない。
    expect(result.nextPolicyActions).toBeUndefined();
  });

  // 【補足】派生ファイル（縮小動画）が消えていれば、そのエントリにハンドルを付けない
  // （使えないハンドルをモデルに渡して失敗するツール呼び出しを誘発しないため）。
  it('withholds the handle of a deleted derived artifact', async () => {
    const { resourceId, degradedPath } = await boundMovie();
    await fs.rm(degradedPath);

    const result = await recallOne(resourceId);

    const derived = result.entries.find((e) => e.kind === 'derived_media')!;
    expect(derived.resourceId).toBeUndefined();
    expect(result.gaps).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ reason: 'artifact_unavailable' }),
      ]),
    );
  });

  it('degrades to a miss with an unavailability gap when the graph lost the binding', async () => {
    // A handle minted in-session, but the store never saw the version
    // (e.g. memory.json was corrupt-rebuilt after binding).
    // セッション内で発行されたハンドルだが、ストアはそのバージョンを一度も見ていない
    // （例: ハンドル発行後に memory.json が破損して作り直された）。
    const resourceId = registry.bind({
      fileId: 'f-ghost',
      fileVersionId: 'v-ghost',
      rootFileId: 'f-ghost',
      fileRef: moviePath,
      mediaType: 'video',
    }).resourceId;

    const result = await recallOne(resourceId);

    expect(result.status).toBe('miss');
    expect(result.entries).toEqual([]);
    expect(result.gaps).toEqual([allChannelsGap('artifact_unavailable')]);
  });
});

// 【補足】nextPolicyActions は gap を埋めるために次に呼ぶべきツールの提案。
// advisor（コンストラクタのオプション）が無ければフィールド自体を出さない。
describe('MediaMemoryRecallService — nextPolicyActions', () => {
  it('omits the field without an advisor and emits its suggestions with one', async () => {
    const { resourceId } = await boundMovie(['degrade']); // speech_text gap （speech_text の gap がある）

    const plain = await recallOne(resourceId);
    expect(plain.nextPolicyActions).toBeUndefined();

    const advised = await recallOne(
      resourceId,
      {},
      recallService(recallConfig(), transcribeAdvisor),
    );
    expect(advised.nextPolicyActions).toEqual([transcribeAdvice(resourceId)]);
  });
});

// 【補足】予算で結果が切り詰められた場合に、そのことが読み手（モデル）に分かるか。
describe('MediaMemoryRecallService — truncation visibility', () => {
  it('says how many matched when the budget cut the list short', async () => {
    const { resourceId } = await boundMovie();

    const full = await recallOne(resourceId);
    // An exhaustive page carries no counter, so a reader seeing the field
    // absent knows it is looking at everything.
    // 全件を含むページにはカウンターを付けないので、フィールドが無ければ
    // 読み手は「すべてを見ている」と分かる。
    expect(full.matchedEntries).toBeUndefined();
    expect(full.entries.length).toBeGreaterThan(1);

    const page = await recallOne(resourceId, { limit: 1 });
    expect(page.entries).toHaveLength(1);
    // A real audit concluded "no keyframes were ever extracted" from a
    // truncated page; the counter is what makes that mistake impossible.
    // 実際の監査で、切り詰められたページから「キーフレームは一度も抽出されていない」と
    // 結論づけた例があった。カウンター（matchedEntries: 一致した総件数）がその誤りを防ぐ。
    expect(page.matchedEntries).toBe(full.entries.length);
  });
});

// 【補足】sideQuery モードの 2 段階プロトコル:
// 1) candidateSummaries(ハンドル): 候補エントリの要約一覧（manifest）を作り、
//    セレクター用の小さなモデルに渡す
// 2) recallSelection(ハンドル, 選ばれた entryId): 選ばれたエントリだけを実体化して返す
// manifest 自体が予算であり、そこに無い entryId や上限超えの選択は丸ごと拒否する。
describe('MediaMemoryRecallService — sideQuery manifest and selection (§9.3)', () => {
  it('summarizes candidates without full text or local paths', async () => {
    const { resourceId } = await boundMovie();
    // Bind the derived artifact's handle too, so a leak has something to
    // leak: an active recall over the same graph mints one.
    // 派生成果物のハンドルも発行しておき、漏れる対象がある状態にする:
    // 同じグラフに対する active 想起がハンドルを 1 つ発行する。
    const active = await recallOne(resourceId);
    const derivedHandle = active.entries.find(
      (e) => e.kind === 'derived_media',
    )!.resourceId!;

    const manifest = await recallService().candidateSummaries([resourceId]);

    expect(manifest.length).toBeGreaterThanOrEqual(3);
    expect(manifest.some((c) => c.role === 'transcript')).toBe(true);
    for (const candidate of manifest) {
      expect((candidate.description ?? '').length).toBeLessThanOrEqual(200);
    }
    // Never a local path or a session handle in selector-visible data. Rows
    // are judged for relevance and answered with entryIds; a handle there is
    // an executable capability that skipped `finishResult`'s availability
    // pass: a resolvable reference to bytes nobody checked still exist.
    // セレクターから見えるデータには、ローカルパスもセッションハンドルも決して含めない。
    // 各行は関連性を判断され、entryId で答えられる。そこにハンドルがあると、それは
    // `finishResult` の存在確認を飛ばした実行可能な権限（capability）になる: まだ存在するか
    // 誰も確認していないバイト列への、解決可能な参照になってしまう。
    const serialized = JSON.stringify(manifest);
    expect(serialized).not.toContain(root);
    expect(serialized).not.toContain(resourceId);
    expect(serialized).not.toContain(derivedHandle);
    expect(serialized).not.toMatch(/media-\d+-[0-9a-f]{8}/);
  });

  it('cuts a manifest description at 200 chars, keeping it a text prefix', async () => {
    // A real transcript is thousands of characters; the manifest holds up
    // to maxCandidateEntries (100) rows and is prompt for the selector
    // model, so an uncapped preview would put whole transcripts in the very
    // request whose job is to decide which transcripts to load.
    // 実際の文字起こしは数千文字ある。manifest は最大 maxCandidateEntries（100）行で、
    // セレクターモデルへのプロンプトになる。プレビューを無制限にすると、どの文字起こしを
    // 読み込むか決めるためのリクエストそのものに、文字起こし全文が入ってしまう。
    const text = 'Two divers surface at dawn near the wreck. '.repeat(20);
    const { resourceId } = await boundMovie(['transcript'], text);

    const manifest = await recallService().candidateSummaries([resourceId]);
    const transcript = manifest.find((c) => c.role === 'transcript')!;

    expect(text.length).toBeGreaterThan(200);
    expect(transcript.description).toHaveLength(200);
    // A preview is only honest if it is a prefix — a reshaped or elided
    // description would have the selector judge relevance on text memory
    // does not hold.
    // プレビューは先頭部分（prefix）である場合にのみ正直である — 形を変えたり
    // 省略したりした説明文だと、セレクターはメモリが保持していないテキストで
    // 関連性を判断することになる。
    expect(text.startsWith(transcript.description!)).toBe(true);
  });

  it('orders the manifest newest first, so the cap drops the oldest rows', async () => {
    const { resourceId } = await boundMovie();

    const manifest = await recallService().candidateSummaries([resourceId]);

    // Newest first: the two policy executions (recorded with 2026
    // completion times), then the transcript, the degraded derivative, and
    // finally the metadata synthesized at recognition.
    // 新しい順: 2 つのポリシー実行（2026 年の完了時刻で記録）、次に文字起こし、
    // 縮小した派生物、最後に認識時に合成されたメタデータ。
    expect(
      manifest.map((c) => `${c.kind}:${c.role ?? c.producer ?? ''}`),
    ).toEqual([
      'execution:omni_transcribe',
      'execution:omni_degrade_video',
      'policy_result:transcript',
      'derived_media:degraded',
      'metadata:',
    ]);

    // Ordering is what decides which rows the cap silently withholds:
    // insertion order would hide the most recent processing — exactly the
    // knowledge most likely to answer the request — behind rows the
    // selector has no way to know were dropped.
    // 並び順こそが、上限でどの行が黙って除外されるかを決める。挿入順だと、最新の処理
    // — まさにリクエストに答えられる可能性が最も高い知識 — が、セレクターには
    // 除外されたと知る手段のない行の陰に隠れてしまう。
    const capped = await recallService(
      sideQueryConfig({ maxCandidateEntries: 2 }),
    ).candidateSummaries([resourceId]);
    expect(capped).toEqual(manifest.slice(0, 2));
  });

  // 【補足】同じ設定なら毎回同じ manifest になる（決定的）。ターンごとに候補が
  // 揺れると、選択結果の検証（次のテスト群）が不安定になるため。
  it('caps the manifest at maxCandidateEntries deterministically', async () => {
    const { resourceId } = await boundMovie();
    const config = sideQueryConfig({ maxCandidateEntries: 2 });

    const first = await recallService(config).candidateSummaries([resourceId]);
    const second = await recallService(config).candidateSummaries([resourceId]);

    expect(first).toHaveLength(2);
    expect(second).toEqual(first);
  });

  it('validates handles like recall(): an unknown handle rejects', async () => {
    await expect(
      recallService().candidateSummaries(['media-9-ffff']),
    ).rejects.toMatchObject({ reason: 'unknown_resource' });
  });

  it('materializes exactly the selected entries via the unified protocol', async () => {
    const { resourceId, degradedPath } = await boundMovie();
    const svc = recallService();
    const manifest = await svc.candidateSummaries([resourceId]);
    const transcript = manifest.find((c) => c.role === 'transcript')!;
    const degraded = manifest.find((c) => c.role === 'degraded')!;

    const result = await svc.recallSelection(
      [resourceId],
      [transcript.entryId, degraded.entryId],
    );

    expect(result.entries.map((e) => e.entryId).sort()).toEqual(
      [transcript.entryId, degraded.entryId].sort(),
    );
    expect(result.status).not.toBe('miss');
    // The selected derived artifact is session-bound like an active
    // recall would bind it.
    // 選ばれた派生成果物は、active 想起と同じようにセッションのハンドルが発行される。
    const degradedEntry = result.entries.find(
      (e) => e.entryId === degraded.entryId,
    )!;
    expect(degradedEntry.resourceId).toBeDefined();
    expect(registry.resolve(degradedEntry.resourceId!)?.fileRef).toBe(
      degradedPath,
    );
  });

  it('materializes a repeated pick once', async () => {
    const { resourceId } = await boundMovie(['transcript']);
    const svc = recallService();
    const manifest = await svc.candidateSummaries([resourceId]);
    const entryId = manifest[0]!.entryId;

    const result = await svc.recallSelection([resourceId], [entryId, entryId]);

    // One pick, not two copies spending the budget on the same content.
    // 選択は 1 つとして扱い、同じ内容に予算を使う 2 つのコピーにはしない。
    expect(result.entries.map((e) => e.entryId)).toEqual([entryId]);
  });

  // 【補足】以下 3 つは recallSelection の拒否条件: manifest に無い entryId、
  // 上限で manifest から外れた実在の entryId、maxSelectedEntries を超える選択。
  // いずれも一部だけ受け付けるのではなく、選択全体を invalid_selection で拒否する。
  it('rejects an entryId outside the manifest wholesale', async () => {
    const { resourceId } = await boundMovie(['transcript']);
    const svc = recallService();
    const manifest = await svc.candidateSummaries([resourceId]);

    await expect(
      svc.recallSelection(
        [resourceId],
        [manifest[0]!.entryId, 'entry-not-in-manifest'],
      ),
    ).rejects.toMatchObject({ reason: 'invalid_selection' });
  });

  it('rejects a real entryId that sits beyond the manifest cap', async () => {
    const { resourceId } = await boundMovie();
    const svc = recallService(sideQueryConfig({ maxCandidateEntries: 2 }));
    const shown = await svc.candidateSummaries([resourceId]);
    const hidden = (await recallService().candidateSummaries([resourceId])).at(
      -1,
    )!.entryId;
    expect(shown.map((c) => c.entryId)).not.toContain(hidden);

    // The manifest IS the budget: validating against the uncapped set would
    // let a selector materialize entries this turn never showed it (a
    // manifest cached from an earlier turn, or a guessed id that exists),
    // quietly spending context on rows the operator's cap had ruled out.
    // manifest こそが予算である: 上限をかける前の集合で検証すると、セレクターが今回の
    // ターンで見せられていないエントリ（以前のターンでキャッシュした manifest や、
    // 推測したら実在した id）を実体化できてしまい、運用者の上限で除外したはずの行に
    // 黙ってコンテキストを費やすことになる。
    await expect(
      svc.recallSelection([resourceId], [hidden]),
    ).rejects.toMatchObject({ reason: 'invalid_selection' });
  });

  it('rejects a selection over maxSelectedEntries wholesale', async () => {
    const { resourceId } = await boundMovie();
    const svc = recallService(sideQueryConfig({ maxSelectedEntries: 1 }));
    const manifest = await svc.candidateSummaries([resourceId]);

    await expect(
      svc.recallSelection(
        [resourceId],
        manifest.slice(0, 2).map((c) => c.entryId),
      ),
    ).rejects.toMatchObject({ reason: 'invalid_selection' });
  });
});
