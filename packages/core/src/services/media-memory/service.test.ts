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
  MediaMemoryService,
  type FileRecognizedEvent,
  type PolicySucceededInput,
} from './index.js';
import { truncateUtf8 } from './service.js';
import { MEDIA_MEMORY_FILE_NAME } from './store.js';
import type { MediaMemorySnapshot } from './types.js';
import { arePermissionBitsEnforced } from '../../test-utils/permission-bits.js';

// 【補足】このファイルの役割:
// media-memory/service.ts の MediaMemoryService（メディアメモリへの唯一の書き込み窓口）の
// テスト。メディアメモリは「ファイル（File）→ バージョン（内容 sha256 ごと）→ 実行
// （PolicyExecution: 縮小・音声抽出・文字起こし等の処理）→ 出力エントリ（派生メディアや
// テキスト結果）」というグラフ（系譜 = lineage）を記録し、同じ処理の再実行を避けたり、
// 後でモデルが「このメディアについて既に分かっていること」を想起できるようにする。
// 2 つの書き込み入口:
// 1. recordFileRecognized(): メディアファイル認識時（packages/core/src/omni/index.ts から）
// 2. commitPolicySucceeded(): 処理ポリシー成功時（omni/policy/orchestrator.ts 等から）
// 本物の一時ディレクトリへ保存し、memory.json を直接読んでグラフの形を確認する。
// 文中の「M §11」等はメモリ設計書の節番号。

let root: string;
let clock: number;

/** Deterministic, strictly increasing timestamps per commit. （コミットごとに決定的かつ単調増加するタイムスタンプ） */
// 【補足】now() を上書き（override）して時刻を固定化し、テストを再現可能にする。
// 「新しいものを優先」系の判定がミリ秒の衝突で揺れないよう、呼ぶたびに 1ms 進める。
class TestMediaMemoryService extends MediaMemoryService {
  protected override now(): string {
    return new Date(clock++).toISOString();
  }
}

let service: TestMediaMemoryService;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'omni-memory-svc-'));
  clock = 1_754_870_400_000; // 2025-08-11T00:00:00Z, arbitrary fixed base （任意の固定基準時刻）
  service = new TestMediaMemoryService(root);
});

afterEach(async () => {
  await fs
    .chmod(path.join(root, MEDIA_MEMORY_FILE_NAME), 0o600)
    .catch(() => {});
  await fs.rm(root, { recursive: true, force: true });
});

// 【補足】chmod による権限剥奪が効く環境か（Windows や root では効かない）。
const canDropPermissions = arePermissionBitsEnforced();

// 【補足】保存された memory.json を直接読んでグラフ全体を返す（サービスの API を
// 経由せずに永続化結果を確認するため）。
async function readSnapshot(): Promise<MediaMemorySnapshot> {
  const raw = await fs.readFile(
    path.join(root, MEDIA_MEMORY_FILE_NAME),
    'utf8',
  );
  return JSON.parse(raw) as MediaMemorySnapshot;
}

const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);
const SHA_OUT = 'c'.repeat(64);
const SHA_TEXT = 'd'.repeat(64);

// 【補足】SHA_A/SHA_B は元動画の内容ハッシュ（2 種類の内容）、SHA_OUT は処理で
// 生成された派生メディア、SHA_TEXT はテキスト出力のハッシュ（64 桁の 16 進数の偽値）。
// recognizedEvent は「81 分の mkv 動画を認識した」イベントの既定値を作る。
function recognizedEvent(
  overrides?: Partial<FileRecognizedEvent>,
): FileRecognizedEvent {
  return {
    fileRef: '/movies/breaking-surface.mkv',
    sha256: SHA_A,
    mediaType: 'video',
    metadata: { durationMs: 4_860_000, width: 1920, height: 1080 },
    sizeBytes: 123_456_789,
    mimeType: 'video/x-matroska',
    origin: 'user',
    source: { protocol: 'local', locator: 'breaking-surface.mkv' },
    recognition: {
      ingestionConfigHash: '',
      detectorVersion: 'omni-sniff-ffprobe/1',
      probeStatus: 'complete',
    },
    ...overrides,
  };
}

// 【補足】source（処理対象のファイル・バージョン）に対して「動画を 480p/1fps に
// 縮小する固定ポリシーが成功した」という入力の既定値を作る。omniConfigHash は
// 処理設定の指紋で、同じ内容・同じ設定なら同じ計算とみなす再利用キーの一部になる。
function succeededInput(
  source: { fileId: string; fileVersionId: string; rootFileId: string },
  overrides?: Partial<PolicySucceededInput>,
): PolicySucceededInput {
  return {
    invocationId: 'deadbeef01234567',
    source,
    executionOrigin: {
      kind: 'fixed_policy',
      policyId: 'downscale-video',
      stage: 'preprocessing',
    },
    toolName: 'omni_downscale_video',
    toolVersion: '1',
    finalArguments: { maxHeight: 480, fps: 1 },
    omniConfigHash: 'fp-' + '0'.repeat(61),
    startedAt: '2026-08-11T00:00:00.000Z',
    completedAt: '2026-08-11T00:00:05.000Z',
    outputs: [
      {
        kind: 'media',
        objectPath: `/store/objects/${SHA_OUT}.mp4`,
        sha256: SHA_OUT,
        mediaType: 'video',
        metadata: { durationMs: 4_860_000, width: 854, height: 480 },
        sizeBytes: 10_000_000,
        mimeType: 'video/mp4',
        disclosure: 'downscaled to 480p/1fps',
      },
    ],
    ...overrides,
  };
}

describe('MediaMemoryService.recordFileRecognized', () => {
  // 【補足】初回はファイルとバージョンを作り（created: true、元ファイルなので
  // rootFileId = 自分の fileId）、同じ内容の再認識では何も増やさない（冪等）。
  it('creates file + version and is idempotent for identical content', async () => {
    const first = await service.recordFileRecognized(recognizedEvent());
    expect(first).toBeDefined();
    expect(first!.created).toBe(true);
    expect(first!.rootFileId).toBe(first!.fileId);

    const second = await service.recordFileRecognized(recognizedEvent());
    expect(second).toMatchObject({
      fileId: first!.fileId,
      fileVersionId: first!.fileVersionId,
      created: false,
    });

    const snapshot = await readSnapshot();
    expect(Object.keys(snapshot.files)).toHaveLength(1);
    expect(Object.keys(snapshot.versions)).toHaveLength(1);
  });

  it('creates a new version on content change and moves CURRENT_VERSION both ways', async () => {
    const v1 = await service.recordFileRecognized(recognizedEvent());
    const v2 = await service.recordFileRecognized(
      recognizedEvent({ sha256: SHA_B }),
    );
    expect(v2!.fileId).toBe(v1!.fileId);
    expect(v2!.fileVersionId).not.toBe(v1!.fileVersionId);
    expect(v2!.created).toBe(true);

    let snapshot = await readSnapshot();
    expect(snapshot.files[v1!.fileId].currentVersionId).toBe(v2!.fileVersionId);

    // Revert on disk: the pointer moves back, no third version appears.
    // ディスク上で元に戻すと、現在バージョンのポインタも戻り、3 つ目のバージョンは
    // 作られない（バージョン ID は内容から決まるため）。
    const reverted = await service.recordFileRecognized(recognizedEvent());
    expect(reverted).toMatchObject({
      fileVersionId: v1!.fileVersionId,
      created: false,
    });
    snapshot = await readSnapshot();
    expect(snapshot.files[v1!.fileId].currentVersionId).toBe(v1!.fileVersionId);
    expect(Object.keys(snapshot.versions)).toHaveLength(2);
  });

  // 【補足】パスが違えば内容が同じでも別ファイル・別バージョンとして記録する
  // （ファイルの同一性はパスで決まり、内容の一致は再利用判定で別途扱う）。
  it('keeps two files with identical bytes as two distinct records (M §11)', async () => {
    const a = await service.recordFileRecognized(recognizedEvent());
    const b = await service.recordFileRecognized(
      recognizedEvent({ fileRef: '/movies/copy.mkv' }),
    );
    expect(b!.fileId).not.toBe(a!.fileId);
    expect(b!.fileVersionId).not.toBe(a!.fileVersionId);
    const snapshot = await readSnapshot();
    expect(Object.keys(snapshot.files)).toHaveLength(2);
  });

  // 【補足】メモリ記録はあくまで補助機能なので、保存に失敗しても例外で本処理
  // （メディアの読み込み）を止めず undefined を返す。
  it.runIf(canDropPermissions)(
    'returns undefined instead of throwing when persistence fails',
    async () => {
      await service.recordFileRecognized(recognizedEvent());
      await fs.chmod(path.join(root, MEDIA_MEMORY_FILE_NAME), 0o000);
      const result = await service.recordFileRecognized(
        recognizedEvent({ sha256: SHA_B }),
      );
      expect(result).toBeUndefined();
    },
  );
});

describe('MediaMemoryService.commitPolicySucceeded', () => {
  it("gives a byte-identical sibling file its own execution, not the first file's", async () => {
    // Two Files with identical bytes and the same policy configuration.
    // The execution key used to be content-only, so B adopted A's
    // execution node: B got ZERO records of its own while A's derivative
    // versions were handed back stamped with B's root (mixed lineage).
    // M §11.2/§11.3: each File writes its own PolicyExecution and
    // provenance; only the underlying computation and bytes are reused.
    //
    // 日本語
    // 内容が同一で、ポリシー設定も同じ 2 つのファイル。以前は実行キーが内容だけで
    // 決まっていたので、B が A の実行ノードを流用していた。その結果 B には自分の
    // 記録が 1 つも無く、一方で A の派生バージョンが B のルートを付けて返される
    // （系譜の混在）状態になっていた。
    // M §11.2/§11.3: 各ファイルは自分自身の PolicyExecution と来歴（provenance）を
    // 書き込む。再利用するのは裏側の計算結果とバイト列だけである。
    const a = (await service.recordFileRecognized(recognizedEvent()))!;
    const b = (await service.recordFileRecognized(
      recognizedEvent({ fileRef: '/movies/copy.mkv' }),
    ))!;

    const commitA = (await service.commitPolicySucceeded(succeededInput(a)))!;
    const commitB = (await service.commitPolicySucceeded(succeededInput(b)))!;

    // Separate execution nodes, and B's is recorded as a reuse of A's.
    // 実行ノードは別々で、B のものは A の再利用（reusedExecutionId）として記録される。
    expect(commitB.executionId).not.toBe(commitA.executionId);
    expect(commitB.created).toBe(true);
    const snapshot = await readSnapshot();
    expect(snapshot.executions[commitB.executionId]).toMatchObject({
      sourceVersionId: b.fileVersionId,
      rootFileId: b.rootFileId,
      reusedExecutionId: commitA.executionId,
    });
    // A's execution is the original — it points at nothing.
    // A の実行がオリジナル — 何も参照していない。
    expect(
      snapshot.executions[commitA.executionId]!.reusedExecutionId,
    ).toBeUndefined();

    // Each side's derivative is rooted in its OWN tree (no borrowed
    // lineage), while both name the same content-addressed object.
    // それぞれの派生物は自分自身のツリーをルートに持つ（借り物の系譜は無い）一方で、
    // どちらも同じ内容アドレス方式（content-addressed）のオブジェクトを指す。
    const bindingA = commitA.mediaBindings.get(SHA_OUT)!;
    const bindingB = commitB.mediaBindings.get(SHA_OUT)!;
    expect(bindingA.rootFileId).toBe(a.rootFileId);
    expect(bindingB.rootFileId).toBe(b.rootFileId);
    expect(bindingB.fileId).not.toBe(bindingA.fileId);
    expect(snapshot.files[bindingA.fileId]!.fileRef).toBe(
      snapshot.files[bindingB.fileId]!.fileRef,
    );
  });

  // 【補足】一方、同じファイルが同じ処理を再実行した場合は既存の実行ノードに
  // 収束し（created: false）、再利用リンクも付かない。
  it('stays idempotent when the SAME file replays the same execution', async () => {
    const a = (await service.recordFileRecognized(recognizedEvent()))!;
    const first = (await service.commitPolicySucceeded(succeededInput(a)))!;
    const replay = (await service.commitPolicySucceeded(succeededInput(a)))!;

    expect(replay.executionId).toBe(first.executionId);
    expect(replay.created).toBe(false);
    expect(replay.mediaBindings.get(SHA_OUT)).toEqual(
      first.mediaBindings.get(SHA_OUT),
    );
    const snapshot = await readSnapshot();
    expect(Object.keys(snapshot.executions)).toHaveLength(1);
    expect(
      snapshot.executions[first.executionId]!.reusedExecutionId,
    ).toBeUndefined();
  });

  it('leaves the derived version pointing at the execution that made it', async () => {
    // A second execution over the same source under a different omni
    // configuration can land on byte-identical output — same derived File,
    // same version. Rewriting the version's producer would make it name an
    // execution whose outputs it is not.
    // 同じソースに対し、omni の設定だけが違う 2 回目の実行が、バイト単位で同一の
    // 出力になることがある — 同じ派生ファイル、同じバージョンになる。そのバージョンの
    // 生成元（producer）を書き換えると、自分がその出力ではない実行を指すことになって
    // しまう。よって producedByExecutionId は最初の実行のまま残す。
    const source = (await service.recordFileRecognized(recognizedEvent()))!;
    const first = (await service.commitPolicySucceeded(
      succeededInput(source),
    ))!;
    const second = (await service.commitPolicySucceeded(
      succeededInput(source, { omniConfigHash: 'fp-' + '1'.repeat(61) }),
    ))!;

    expect(second.executionId).not.toBe(first.executionId);
    const derivedVersionId = first.mediaBindings.get(SHA_OUT)!.fileVersionId;
    expect(second.mediaBindings.get(SHA_OUT)!.fileVersionId).toBe(
      derivedVersionId,
    );
    const snapshot = await readSnapshot();
    expect(snapshot.versions[derivedVersionId]!.producedByExecutionId).toBe(
      first.executionId,
    );
  });

  // 【補足】1 回のコミットで記録されるグラフの形をまとめて確認する:
  // - 実行（execution）: どのバージョンに何のツールを使ったか、出力エントリへの参照
  // - 派生バージョン: parentVersionId（元バージョン）と producedByExecutionId（生成した実行）
  // - 派生ファイル: origin 'policy'、rootFileId は元ファイル
  // - エントリ: kind 'derived_media'、チャネル（動画なので visual と acoustic）、
  //   coverage（元メディアのどこまでを網羅するか）、管理領域内の実体への参照
  it('commits execution + derived version + entry atomically with lineage edges', async () => {
    const source = (await service.recordFileRecognized(recognizedEvent()))!;
    const commit = await service.commitPolicySucceeded(succeededInput(source));
    expect(commit).toBeDefined();
    expect(commit!.created).toBe(true);

    const binding = commit!.mediaBindings.get(SHA_OUT);
    expect(binding).toBeDefined();
    expect(binding!.rootFileId).toBe(source.rootFileId);

    const snapshot = await readSnapshot();
    const execution = snapshot.executions[commit!.executionId];
    expect(execution).toMatchObject({
      invocationId: 'deadbeef01234567',
      sourceVersionId: source.fileVersionId,
      rootFileId: source.rootFileId,
      toolName: 'omni_downscale_video',
    });
    expect(execution.outputRefs).toHaveLength(1);

    const derivedVersion = snapshot.versions[binding!.fileVersionId];
    expect(derivedVersion).toMatchObject({
      sha256: SHA_OUT,
      parentVersionId: source.fileVersionId,
      producedByExecutionId: commit!.executionId,
    });
    expect(snapshot.files[binding!.fileId]).toMatchObject({
      origin: 'policy',
      rootFileId: source.rootFileId,
    });

    const entry = snapshot.entries[execution.outputRefs[0]];
    expect(entry).toMatchObject({
      kind: 'derived_media',
      derivedVersionId: binding!.fileVersionId,
      parentVersionId: source.fileVersionId,
      producedByExecutionId: commit!.executionId,
      channels: ['visual', 'acoustic'],
      coverage: { mode: 'complete', scope: {} },
    });
    expect(entry.artifactRef).toMatchObject({
      storage: 'managed',
      managedId: `sha256/${SHA_OUT}`,
    });
  });

  it('converges replays on the same execution node (content-identity key)', async () => {
    const source = (await service.recordFileRecognized(recognizedEvent()))!;
    const first = await service.commitPolicySucceeded(succeededInput(source));
    // Different invocation (degradation-cache hit), same content identity.
    // 呼び出し（invocation）は別（劣化処理キャッシュのヒット）だが、内容としての同一性は同じ。
    const replay = await service.commitPolicySucceeded(
      succeededInput(source, { invocationId: 'cache-hit' }),
    );
    expect(replay!.executionId).toBe(first!.executionId);
    expect(replay!.created).toBe(false);
    expect(replay!.mediaBindings.get(SHA_OUT)).toEqual(
      first!.mediaBindings.get(SHA_OUT),
    );
    const snapshot = await readSnapshot();
    expect(Object.keys(snapshot.executions)).toHaveLength(1);
    expect(Object.keys(snapshot.entries)).toHaveLength(1);
    // The replay's invocationId is NOT rewritten onto the record.
    // 再実行側の invocationId で記録が書き換えられることはない。
    expect(snapshot.executions[first!.executionId].invocationId).toBe(
      'deadbeef01234567',
    );
  });

  it('creates distinct executions for distinct tool configurations', async () => {
    const source = (await service.recordFileRecognized(recognizedEvent()))!;
    const first = await service.commitPolicySucceeded(succeededInput(source));
    const other = await service.commitPolicySucceeded(
      succeededInput(source, { omniConfigHash: 'fp-other' }),
    );
    expect(other!.executionId).not.toBe(first!.executionId);
    expect(other!.created).toBe(true);
  });

  // 【補足】テキスト出力（文字起こし等）は派生バージョンを作らず policy_result
  // エントリになる。本文の一部を inlineText としてメモリ内に埋め込むが、
  // maxInlineTextBytes（ここでは 10 バイト）で UTF-8 の文字境界を守って切り詰める。
  // 全文は管理領域のファイル（artifactRef）から取得できる。
  it('persists text outputs as policy_result entries with bounded inlineText', async () => {
    const bounded = new TestMediaMemoryService(root, {
      maxInlineTextBytes: 10,
    });
    const source = (await bounded.recordFileRecognized(recognizedEvent()))!;
    const commit = await bounded.commitPolicySucceeded(
      succeededInput(source, {
        outputs: [
          {
            kind: 'text',
            objectPath: `/store/objects/${SHA_OUT}.txt`,
            sha256: SHA_OUT,
            mimeType: 'text/plain',
            text: '你好世界这段文本很长', // 3 bytes per CJK code point （CJK 文字は 1 文字 3 バイト）
            sizeBytes: 30,
            role: 'transcript',
          },
        ],
      }),
    );
    expect(commit!.mediaBindings.size).toBe(0);
    const snapshot = await readSnapshot();
    const entry =
      snapshot.entries[snapshot.executions[commit!.executionId].outputRefs[0]];
    expect(entry.kind).toBe('policy_result');
    expect(entry.derivedVersionId).toBeUndefined();
    // 10-byte budget over 3-byte code points → 3 characters, never split.
    // 10 バイトの予算に 3 バイト文字 → 3 文字（9 バイト）。文字の途中で切らない。
    expect(entry.inlineText).toBe('你好世');
    expect(entry.channels).toEqual(['speech_text']);
    // Full content stays reachable through the managed artifact.
    // 全文は管理下の成果物（managed artifact）を通じて引き続き取得できる。
    expect(entry.artifactRef?.managedId).toBe(`sha256/${SHA_OUT}`);
  });

  // 【補足】テキスト出力のチャネル（そのテキストが元メディアのどの情報を表すか）は
  // 元のモダリティから決まる: 画像のキャプション → visual、音声 → acoustic、
  // 動画の要約 → visual + acoustic（文字起こしの場合は speech_text）。
  it.each([
    ['image', 'caption', ['visual']],
    ['audio', 'caption', ['acoustic']],
    ['video', 'summary', ['visual', 'acoustic']],
  ] as const)(
    'derives %s %s text channels from the source modality',
    async (mediaType, role, expectedChannels) => {
      const source = (await service.recordFileRecognized(
        recognizedEvent({ mediaType }),
      ))!;
      const commit = await service.commitPolicySucceeded(
        succeededInput(source, {
          outputs: [
            {
              kind: 'text',
              objectPath: `/store/objects/${SHA_TEXT}.txt`,
              sha256: SHA_TEXT,
              mimeType: 'text/plain',
              text: `${mediaType} ${role}`,
              sizeBytes: 20,
              role,
            },
          ],
        }),
      );
      const snapshot = await readSnapshot();
      const entry =
        snapshot.entries[
          snapshot.executions[commit!.executionId].outputRefs[0]
        ];
      expect(entry.channels).toEqual(expectedChannels);
    },
  );

  it('records every output of a multi-output execution under one execution', async () => {
    // Real policy runs deliver more than one artifact (extract the audio
    // track AND its transcript; downscale AND a poster frame). Recording
    // only the first would have memory report the run as done while half
    // its products are invisible to recall and to reuse — the next
    // identical run then re-derives what memory silently dropped.
    // 実際のポリシー実行は複数の成果物を出す（音声トラックの抽出「と」その文字起こし、
    // 縮小「と」ポスターフレーム）。最初の 1 つしか記録しないと、メモリは実行を完了と
    // 報告しながら、成果物の半分が想起からも再利用からも見えなくなる — そして次の
    // 同一実行は、メモリが黙って落としたものを作り直すことになる。
    const source = (await service.recordFileRecognized(recognizedEvent()))!;
    const input = succeededInput(source, {
      toolName: 'omni_extract_audio',
      outputs: [
        {
          kind: 'media',
          objectPath: `/store/objects/${SHA_OUT}.m4a`,
          sha256: SHA_OUT,
          mediaType: 'audio',
          metadata: { durationMs: 4_860_000 },
          sizeBytes: 5_000_000,
          mimeType: 'audio/mp4',
          role: 'extracted_audio',
        },
        {
          kind: 'text',
          objectPath: `/store/objects/${SHA_TEXT}.txt`,
          sha256: SHA_TEXT,
          mimeType: 'text/plain',
          text: 'Two divers surface at dawn.',
          sizeBytes: 27,
          role: 'transcript',
        },
      ],
    });
    const commit = (await service.commitPolicySucceeded(input))!;

    // Only the media output becomes a version the orchestrator can thread.
    // オーケストレーター（次の処理段へ受け渡す側）が引き継げるバージョンになるのは
    // メディア出力だけ（テキストは mediaBindings に入らない）。
    expect([...commit.mediaBindings.keys()]).toEqual([SHA_OUT]);

    const snapshot = await readSnapshot();
    const execution = snapshot.executions[commit.executionId];
    expect(execution.outputRefs).toHaveLength(2);
    expect(Object.keys(snapshot.executions)).toHaveLength(1);
    const [audio, transcript] = execution.outputRefs.map(
      (id) => snapshot.entries[id],
    );
    expect(audio).toMatchObject({
      kind: 'derived_media',
      role: 'extracted_audio',
      derivedVersionId: commit.mediaBindings.get(SHA_OUT)!.fileVersionId,
      parentVersionId: source.fileVersionId,
      producedByExecutionId: commit.executionId,
      channels: ['acoustic'],
    });
    expect(transcript).toMatchObject({
      kind: 'policy_result',
      role: 'transcript',
      inlineText: 'Two divers surface at dawn.',
      parentVersionId: source.fileVersionId,
      producedByExecutionId: commit.executionId,
      channels: ['speech_text'],
    });
    expect(transcript.derivedVersionId).toBeUndefined();
    expect(transcript.outputId).not.toBe(audio.outputId);

    // Reuse must offer the whole set: a caller that re-runs this exact
    // computation skips it entirely, so a partially recorded set would hand
    // back an audio track with no transcript and call it a complete reuse.
    // 再利用は出力の全セットを提示しなければならない。まったく同じ計算を再実行
    // しようとする呼び出し側はそれを丸ごとスキップするので、一部しか記録されて
    // いないと、文字起こし抜きの音声トラックを返しながら「完全な再利用」と称する
    // ことになる。【補足】findReusableOutputs(元の内容ハッシュ, 設定ハッシュ) が再利用の問い合わせ。
    const reusable = await service.findReusableOutputs(
      SHA_A,
      input.omniConfigHash,
    );
    expect(reusable!.executionId).toBe(commit.executionId);
    expect(reusable!.outputs.map((o) => `${o.kind}:${o.sha256}`)).toEqual([
      `media:${SHA_OUT}`,
      `text:${SHA_TEXT}`,
    ]);
  });

  // 【補足】キーフレーム（動画から抜き出した静止画）は動画全体を間引いて見た
  // ものなので、coverage は 'sampled'（標本）、チャネルは visual のみ。
  it('derives sampled coverage for keyframe outputs', async () => {
    const source = (await service.recordFileRecognized(recognizedEvent()))!;
    const commit = await service.commitPolicySucceeded(
      succeededInput(source, {
        outputs: [
          {
            kind: 'media',
            objectPath: `/store/objects/${SHA_OUT}.jpg`,
            sha256: SHA_OUT,
            mediaType: 'image',
            metadata: { width: 854, height: 480 },
            sizeBytes: 50_000,
            mimeType: 'image/jpeg',
            role: 'keyframe',
          },
        ],
      }),
    );
    const snapshot = await readSnapshot();
    const entry =
      snapshot.entries[snapshot.executions[commit!.executionId].outputRefs[0]];
    expect(entry.coverage).toEqual({ mode: 'sampled', scope: {} });
    expect(entry.channels).toEqual(['visual']);
  });

  it('derives partial coverage for clip outputs', async () => {
    const source = (await service.recordFileRecognized(recognizedEvent()))!;
    const commit = await service.commitPolicySucceeded(
      succeededInput(source, {
        toolName: 'omni_extract_clip',
        outputs: [
          {
            kind: 'media',
            objectPath: `/store/objects/${SHA_OUT}.mp4`,
            sha256: SHA_OUT,
            mediaType: 'video',
            metadata: { durationMs: 30_000, width: 1920, height: 1080 },
            sizeBytes: 2_000_000,
            mimeType: 'video/mp4',
            role: 'clip',
          },
        ],
      }),
    );
    const snapshot = await readSnapshot();
    const entry =
      snapshot.entries[snapshot.executions[commit!.executionId].outputRefs[0]];
    // A clip is one slice of a 81-minute film. Recording it as `complete`
    // would let the gap derivation count the version's visual and acoustic
    // channels as fully covered, so recall reports nothing missing and the
    // model answers about the whole film from a 30-second excerpt — the
    // overclaim coverage exists to prevent.
    // クリップは 81 分の映画の一部分にすぎない。これを `complete` として記録すると、
    // 欠落（gap）の算出がそのバージョンの visual と acoustic チャネルを完全に網羅済みと
    // 数えてしまう。すると想起は「欠落なし」と報告し、モデルは 30 秒の抜粋から映画
    // 全体について答えてしまう — coverage はまさにこの過大主張を防ぐために存在する。
    expect(entry.coverage).toEqual({ mode: 'partial', scope: {} });
    expect(entry.channels).toEqual(['visual', 'acoustic']);
  });
});

// 【補足】findBindingBySha256 は内容ハッシュからファイル・バージョンの組を引く
// （omni/reactive-degrade.ts で使用）。同じ内容のものが複数あれば最新を優先する。
describe('MediaMemoryService.findBindingBySha256', () => {
  it('returns the binding for known content and undefined for unknown', async () => {
    const source = (await service.recordFileRecognized(recognizedEvent()))!;
    await expect(service.findBindingBySha256(SHA_A)).resolves.toEqual({
      fileId: source.fileId,
      fileVersionId: source.fileVersionId,
      rootFileId: source.rootFileId,
    });
    await expect(service.findBindingBySha256(SHA_B)).resolves.toBeUndefined();
  });

  it('prefers the newest version when several match', async () => {
    await service.recordFileRecognized(recognizedEvent());
    const newer = (await service.recordFileRecognized(
      recognizedEvent({ fileRef: '/movies/copy.mkv' }),
    ))!;
    const found = await service.findBindingBySha256(SHA_A);
    expect(found).toEqual({
      fileId: newer.fileId,
      fileVersionId: newer.fileVersionId,
      rootFileId: newer.rootFileId,
    });
  });
});

// 【補足】collectVersionOutputRoles はあるバージョンについて既に作られた出力の
// 役割（role: transcript, extracted_audio 等）の集合を返す。派生バージョンを辿った
// 先（部分グラフ）の出力も含めるので、「この動画は文字起こし済みか」を判定でき、
// 同じ処理を二重に走らせずに済む。
describe('MediaMemoryService.collectVersionOutputRoles', () => {
  it('returns an empty set for a version with no recorded outputs', async () => {
    const source = (await service.recordFileRecognized(recognizedEvent()))!;
    await expect(
      service.collectVersionOutputRoles({
        fileId: source.fileId,
        fileVersionId: source.fileVersionId,
        rootFileId: source.rootFileId,
      }),
    ).resolves.toEqual(new Set());
  });

  it('collects roles of outputs committed against the version itself', async () => {
    const source = (await service.recordFileRecognized(recognizedEvent()))!;
    await service.commitPolicySucceeded(
      succeededInput(source, {
        outputs: [
          {
            kind: 'text',
            objectPath: `/store/objects/${SHA_TEXT}.txt`,
            sha256: SHA_TEXT,
            mimeType: 'text/plain',
            text: 'full transcript',
            sizeBytes: 15,
            role: 'transcript',
          },
        ],
      }),
    );
    const roles = await service.collectVersionOutputRoles({
      fileId: source.fileId,
      fileVersionId: source.fileVersionId,
      rootFileId: source.rootFileId,
    });
    expect(roles).toEqual(new Set(['transcript']));
  });

  it('sees roles recorded on DERIVED versions (the §4.1 extract→transcribe chain)', async () => {
    const source = (await service.recordFileRecognized(recognizedEvent()))!;
    // Step 1: extract_audio on the video → derived audio version.
    // 手順 1: 動画に extract_audio を実行 → 派生した音声バージョンができる。
    const extract = (await service.commitPolicySucceeded(
      succeededInput(source, {
        outputs: [
          {
            kind: 'media',
            objectPath: `/store/objects/${SHA_OUT}.wav`,
            sha256: SHA_OUT,
            mediaType: 'audio',
            metadata: { durationMs: 4_860_000 },
            sizeBytes: 46_656_000,
            mimeType: 'audio/wav',
            role: 'extracted_audio',
          },
        ],
      }),
    ))!;
    const audioBinding = extract.mediaBindings.get(SHA_OUT)!;
    expect(audioBinding).toBeDefined();

    // Step 2: transcribe the DERIVED audio — the transcript entry is
    // parented to the audio version, not the video version.
    // 手順 2: 「派生した」音声を文字起こしする — 文字起こしエントリの親は
    // 動画バージョンではなく音声バージョンになる。
    await service.commitPolicySucceeded(
      succeededInput(audioBinding, {
        toolName: 'omni_transcribe_audio',
        outputs: [
          {
            kind: 'text',
            objectPath: `/store/objects/${SHA_TEXT}.txt`,
            sha256: SHA_TEXT,
            mimeType: 'text/plain',
            text: 'full transcript',
            sizeBytes: 15,
            role: 'transcript',
          },
        ],
      }),
    );

    // Querying the VIDEO version must still surface the transcript role:
    // the audio version is in its derived subgraph.
    // 「動画」バージョンを問い合わせても transcript の役割が見えなければならない:
    // 音声バージョンは動画の派生部分グラフに含まれるため。
    const roles = await service.collectVersionOutputRoles({
      fileId: source.fileId,
      fileVersionId: source.fileVersionId,
      rootFileId: source.rootFileId,
    });
    expect(roles).toEqual(new Set(['transcript', 'extracted_audio']));
  });

  it('returns an empty set for an unknown version id', async () => {
    await expect(
      service.collectVersionOutputRoles({
        fileId: 'x'.repeat(16),
        fileVersionId: 'y'.repeat(16),
        rootFileId: 'z'.repeat(16),
      }),
    ).resolves.toEqual(new Set());
  });
});

// 【補足】truncateUtf8(text, maxBytes) は UTF-8 のバイト数上限で文字列を切る。
// JavaScript の文字列長は UTF-16 単位なので、バイト数で切るには専用処理が必要。
describe('truncateUtf8', () => {
  it('returns short text unchanged', () => {
    expect(truncateUtf8('hello', 10)).toBe('hello');
  });

  it('never splits a code point', () => {
    expect(truncateUtf8('a你b', 3)).toBe('a'); // '你' needs 3 bytes, only 2 left （'你' は 3 バイト必要だが残り 2 バイト）
    expect(truncateUtf8('a你b', 4)).toBe('a你');
    expect(truncateUtf8('🎬🎬', 5)).toBe('🎬'); // 4-byte emoji （4 バイトの絵文字）
  });
});
