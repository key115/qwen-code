/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import type { Config } from '../../config/config.js';
import type { PolicyArtifactBatch } from '../../core/turn.js';
import type { MediaPolicyToolDescriptor } from '../../tools/tools.js';
import { createDebugLogger } from '../../utils/debugLogger.js';
import {
  MediaMemoryService,
  MEDIA_DETECTOR_VERSION,
  type MediaMemoryBinding,
  type OmniMediaRegistryView,
  type OmniMemoryConfigView,
  type PolicyOutputInput,
} from '../../services/media-memory/index.js';
import {
  extensionForMime,
  hashFileSha256,
  recognizeMediaFile,
} from '../recognition.js';
import { OmniObjectStore } from '../storage.js';
import { computePolicyFingerprint } from './degradation-cache.js';
import {
  assertRequiredOutputsPresent,
  validateArtifact,
} from './orchestrator.js';

const debugLogger = createDebugLogger('omni:memory');

/**
 * Model/client-origin half of the `OmniPolicySucceeded` boundary (memory
 * design M §7.1: «固定调用、模型 ToolCall 和 direct client 调用在成功后
 * 都进入同一个 OmniPolicySucceeded 逻辑边界»).
 *
 * The fixed-policy orchestrator commits its own successes inline, where it
 * already holds the staging dir, the promoted objects and the source
 * binding. A gated model call has no orchestrator around it: the scheduler
 * (and ACP's own executor) capture the raw `PolicyArtifactBatch` and hand
 * it here, which walks the same gates in the same order — validate against
 * the descriptor, require declared outputs, promote to the object store,
 * THEN commit (M §6.4 / S §5: no record may reference bytes that are not
 * yet in `objects/`).
 *
 * Without this, evidence gathering never accumulated: recall reported a
 * gap, the advisor suggested a tool, the model called it, the tool
 * succeeded — and the next session's recall reported the identical gap
 * because nothing was ever written.
 *
 * Collection failure never affects the tool call (D12): everything is
 * caught and logged.
 *
 * 日本語
 * `OmniPolicySucceeded` 境界のうち、モデル/クライアント起点の側（メモリー設計 M §7.1:
 * 「固定呼び出し、モデルの ToolCall、直接のクライアント呼び出しは、成功後いずれも同じ
 * OmniPolicySucceeded の論理境界に入る」）。
 *
 * 固定ポリシーのオーケストレーターは自身の成功をその場でコミットする。そこではステージング
 * ディレクトリ、昇格済みオブジェクト、元のバインディングをすでに持っている。ゲート対象のモデル
 * 呼び出しにはオーケストレーターが無い: スケジューラー（と ACP 独自の実行器）が生の
 * `PolicyArtifactBatch` を捕まえてここに渡し、ここで同じゲートを同じ順で通す — 記述子に対する検証、
 * 宣言された出力の必須チェック、オブジェクトストアへの昇格、「その後に」コミット（M §6.4 / S §5:
 * どの記録も、まだ `objects/` に無いバイト列を参照してはならない）。
 *
 * これが無いと、証拠の収集がまったく蓄積されなかった: 想起が欠落を報告し、アドバイザーがツールを
 * 提案し、モデルがそれを呼び、ツールは成功した — それでも何も書き込まれていないので、次のセッションの
 * 想起は同じ欠落を報告していた。
 *
 * 収集の失敗はツール呼び出しに決して影響しない（D12）: すべて捕捉してログに出す。
 *
 * 【補足】このファイルの役割: モデルが直接呼んだメディアポリシーツールの成果物を、メディアメモリー
 * （memory.json）に「実行記録」として保存する。呼び出し元: packages/core/src/core/coreToolScheduler.ts
 * と packages/cli/src/acp-integration/session/Session.ts（ツール成功後に動的 import して呼ぶ）。
 * 手順: 1) 元ファイルのバインディング解決 → 2) validateArtifact で成果物を検証（出力ディレクトリ内に
 * あるか等）→ 3) 必須出力の確認 → 4) OmniObjectStore へ putFile で昇格 → 5) commitPolicySucceeded。
 */
export async function collectModelPolicyCall(params: {
  config: Config;
  batch: PolicyArtifactBatch;
  descriptor: MediaPolicyToolDescriptor;
  /** Resolved arguments the tool actually ran with (post-gate: a
   * `resourceId` the caller passed has already become `inputPath`). */
  /** 日本語: ツールが実際に実行された解決済み引数（ゲート通過後: 呼び出し元が渡した `resourceId` は
   * すでに `inputPath` に変換済み）。 */
  args: Record<string, unknown>;
  /** Epoch ms when the tool actually began executing. The caller owns this
   * — measuring it here would time the COLLECTION, not the work. */
  /** 日本語: ツールが実際に実行を開始した時刻（エポックミリ秒）。呼び出し元が責任を持つ —
   * ここで計測すると、作業ではなく「収集」の時間を測ってしまう。 */
  startedAt?: number;
  signal?: AbortSignal;
}): Promise<void> {
  const { config, batch, descriptor, args, signal } = params;
  // Fixed-policy successes are committed by the orchestrator itself; a
  // second commit here would be a duplicate write of the same execution.
  // 日本語: 固定ポリシーの成功はオーケストレーター自身がコミットする。ここで再度コミットすると、
  // 同じ実行の重複書き込みになる。
  if (batch.executionOrigin.kind === 'fixed_policy') return;
  // 【補足】メモリー機能が無効なら何もしない。`config as OmniMemoryConfigView` は型アサーション
  // （Java のキャストに近いが実行時チェックは無い）で、任意メソッドを `?.()` で安全に呼ぶ。
  const memoryConfig = (config as OmniMemoryConfigView).getOmniMemoryConfig?.();
  if (!memoryConfig) return;

  const inputPath = args['inputPath'];
  const outputDir = args['outputDir'];
  if (typeof inputPath !== 'string' || typeof outputDir !== 'string') return;

  try {
    const store = new OmniObjectStore(config.storage.getQwenDir());
    const memory = new MediaMemoryService(store.getOmniRootDir(), {
      maxInlineTextBytes: memoryConfig.collection.maxInlineTextBytes,
    });

    const source = await resolveSourceBinding({
      config,
      memory,
      inputPath,
      signal,
    });
    if (!source) return;

    // Fall back to "now" only when the caller could not supply the real
    // start; that degrades the recorded duration, never correctness.
    // 日本語: 呼び出し元が本当の開始時刻を渡せなかったときだけ「現在時刻」にフォールバックする。
    // それで劣化するのは記録される所要時間だけで、正しさではない。
    const startedAt = new Date(params.startedAt ?? Date.now()).toISOString();
    // Same containment rule the orchestrator applies to its staging dir:
    // an artifact must live inside the output directory the call declared.
    // 日本語: オーケストレーターがステージングディレクトリに適用するのと同じ封じ込めルール:
    // 成果物は呼び出しが宣言した出力ディレクトリの中になければならない。
    // 【補足】Promise.all で全成果物を並行に検証し、1 つでも失敗すれば catch へ進む。
    const validated = await Promise.all(
      batch.artifacts.map((artifact) =>
        validateArtifact(artifact, descriptor, path.resolve(outputDir), signal),
      ),
    );
    assertRequiredOutputsPresent(descriptor, validated, batch.toolName);

    // 【補足】検証済み成果物をオブジェクトストアに格納し（内容ハッシュでアドレス付け）、
    // メモリーに記録する PolicyOutputInput（media か text）に変換する。`as const` は
    // kind をリテラル型 'media' / 'text' に固定し、判別可能ユニオンとして型付けさせるため。
    const outputs: PolicyOutputInput[] = await Promise.all(
      validated.map(async (artifact) => {
        const mimeType =
          artifact.kind === 'media'
            ? artifact.recognized.detectedMimeType
            : artifact.mimeType;
        const put = await store.putFile(
          artifact.absolutePath,
          artifact.sha256,
          extensionForMime(mimeType),
          signal,
        );
        return artifact.kind === 'media'
          ? {
              kind: 'media' as const,
              objectPath: put.objectPath,
              sha256: artifact.sha256,
              mediaType: artifact.recognized.modality,
              metadata: artifact.recognized.metadata,
              sizeBytes: artifact.recognized.sizeBytes,
              mimeType: artifact.recognized.detectedMimeType,
              role: artifact.role,
              disclosure: artifact.disclosure,
            }
          : {
              kind: 'text' as const,
              objectPath: put.objectPath,
              sha256: artifact.sha256,
              mimeType: artifact.mimeType,
              text: artifact.text,
              sizeBytes: artifact.sizeBytes,
              role: artifact.role,
              disclosure: artifact.disclosure,
            };
      }),
    );

    // Reserved runtime keys are per-invocation plumbing, not reproducible
    // configuration — the same exclusion the fingerprint applies.
    // 日本語: 予約済みの実行時キーは呼び出しごとの配管であり、再現可能な設定ではない —
    // 指紋（fingerprint）が適用するのと同じ除外。
    const finalArguments: Record<string, unknown> = { ...args };
    delete finalArguments['inputPath'];
    delete finalArguments['outputDir'];
    delete finalArguments['resourceId'];

    const commit = await memory.commitPolicySucceeded({
      invocationId: batch.invocationId,
      source,
      executionOrigin: batch.executionOrigin,
      toolName: batch.toolName,
      ...(descriptor.version !== undefined
        ? { toolVersion: descriptor.version }
        : {}),
      finalArguments,
      omniConfigHash: computePolicyFingerprint(
        batch.toolName,
        args,
        descriptor.version,
      ),
      startedAt,
      completedAt: new Date().toISOString(),
      outputs,
    });
    // `created: false` is a content-identity replay: the same file already
    // recorded this execution (a same-invocation retry, or a degradation
    // cache hit). Worth distinguishing in the log, because "no new
    // execution appeared in memory.json" otherwise reads identically to a
    // collection that silently did nothing.
    //
    // 日本語
    // `created: false` は内容の同一性による再生（replay）: 同じファイルがこの実行をすでに記録している
    // （同一呼び出しの再試行、または劣化キャッシュのヒット）。ログで区別する価値がある。さもないと
    // 「memory.json に新しい実行が現れない」ことが、黙って何もしなかった収集と見分けがつかないため。
    debugLogger.debug(
      `omni memory: ${commit?.created === false ? 'replayed' : 'recorded'} ` +
        `${batch.toolName} (${batch.executionOrigin.kind}) with ` +
        `${outputs.length} output(s)`,
    );
  } catch (err) {
    // 【補足】中断（abort）による失敗は正常な終了としてログも出さない。それ以外も握りつぶし、ツール結果には影響させない。
    if (signal?.aborted) return;
    debugLogger.debug(
      `omni memory: collecting ${batch.toolName} (${batch.executionOrigin.kind}) ` +
        `failed, skipping: ${err instanceof Error ? err.message : err}`,
    );
  }
}

/**
 * Memory identity of the source the call ran against. A handle-driven call
 * already has one in the session registry (the gate resolved that handle
 * into `inputPath`), so the file is not re-hashed; a call that named a raw
 * path falls back to recognizing it, which is an idempotent upsert.
 *
 * 日本語
 * 呼び出しが対象とした元ファイルのメモリー上の識別情報。ハンドル経由の呼び出しはセッション
 * レジストリにすでにそれを持っている（ゲートがそのハンドルを `inputPath` に解決した）ので、ファイルを
 * 再ハッシュしない。生のパスを指定した呼び出しは、そのファイルの認識（recognize）にフォールバックする。
 * これは冪等な upsert（あれば更新・無ければ挿入）である。
 */
async function resolveSourceBinding(params: {
  config: Config;
  memory: MediaMemoryService;
  inputPath: string;
  signal?: AbortSignal;
}): Promise<MediaMemoryBinding | undefined> {
  const { config, memory, inputPath, signal } = params;
  const bound = (config as OmniMediaRegistryView)
    .getOmniMediaResourceRegistry?.()
    ?.resolveByFileRef(inputPath);
  if (bound) {
    return {
      fileId: bound.fileId,
      fileVersionId: bound.fileVersionId,
      rootFileId: bound.rootFileId,
    };
  }
  const recognized = await recognizeMediaFile(inputPath, { signal });
  const sha256 = await hashFileSha256(inputPath, signal);
  return memory.recordFileRecognized({
    fileRef: inputPath,
    sha256,
    mediaType: recognized.modality,
    metadata: recognized.metadata,
    sizeBytes: recognized.sizeBytes,
    mimeType: recognized.detectedMimeType,
    origin: 'user',
    source: { protocol: 'local', locator: path.basename(inputPath) },
    recognition: {
      ingestionConfigHash: '',
      detectorVersion: MEDIA_DETECTOR_VERSION,
      probeStatus: 'complete',
    },
  });
}
