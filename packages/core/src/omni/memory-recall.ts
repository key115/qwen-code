/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import type { Config } from '../config/config.js';
import { ToolNames } from '../tools/tool-names.js';
import {
  MediaMemoryService,
  MediaMemoryRecallService,
  type MediaMemoryNextPolicyAction,
  type MediaMemoryRecallAdvisor,
} from '../services/media-memory/index.js';
import { formatResourceHandleText } from './disclosure.js';
import { resolveMediaPolicyModelAccess } from './policy/model-access.js';
import { OmniObjectStore } from './storage.js';
import type { MediaChannel } from '../services/media-memory/index.js';
import type { OmniModality } from './recognition.js';

/**
 * Session wiring for media-memory recall (M §9): both recall surfaces —
 * the active `omni_recall_media_memory` tool and the passive sideQuery
 * selector — build their service through this one module, so the advisor
 * and root-dir derivation cannot drift between them.
 *
 * 日本語
 * メディアメモリ想起（recall）のセッション配線（M §9）: 2 つの想起経路 — 能動的な
 * `omni_recall_media_memory` ツールと、受動的な sideQuery セレクター — は、どちらもこの 1 つの
 * モジュールを通してサービスを組み立てる。これにより、アドバイザーとルートディレクトリの導出が
 * 両者の間でずれることがない。
 */

// 【補足】このファイルの役割: メディアメモリ（過去に処理したメディアの書き起こし・キーフレーム等の記録）
// の想起サービスを、セッションの Config から組み立てる配線モジュール。
// 主な呼び出し元:
//   - packages/core/src/omni/recall-media-memory-tool.ts（能動想起ツール）
//   - packages/core/src/omni/memory-side-query.ts（受動想起 sideQuery）
//   - packages/cli/src/ui/hooks/atCommandProcessor.ts（@参照時の reanchorRememberedMedia）
// 実体のサービスは packages/core/src/services/media-memory/ にある。

/** First evidence-gathering step for one uncovered channel of a media
 * type. Only DIRECT steps are suggested (a video's speech_text gap
 * suggests extracting the audio track, not the audio-input transcribe
 * tool — the model chains from there). */
// あるメディア種別の、まだ網羅されていないチャネル 1 つに対する最初の証拠収集ステップ。
// 直接的なステップだけを提案する（動画の speech_text の欠落には、音声入力用の書き起こしツールではなく
// 音声トラックの抽出を提案する。モデルはそこから次の処理へつなげる）。
// 【補足】チャネル（MediaChannel）は証拠の種類: 'visual'（映像）、'acoustic'（音声トラック）、
// 'speech_text'（発話の書き起こし）など。reason の文字列はモデルに見える提案理由。
const GAP_STEP: ReadonlyArray<{
  mediaType: OmniModality;
  channels: readonly MediaChannel[];
  toolName: string;
  reason: string;
}> = [
  {
    mediaType: 'video',
    channels: ['visual'],
    toolName: ToolNames.OMNI_EXTRACT_KEYFRAMES,
    reason: 'no visual evidence collected yet: extract keyframes',
  },
  {
    mediaType: 'video',
    // 'acoustic' ONLY. Extracting the track covers `acoustic`, which
    // leaves `speech_text` open — so matching on speech_text too made the
    // advisor re-suggest extraction in the very payload that returns the
    // extracted audio. A wholly unprocessed video still matches (its gap
    // contains acoustic) and the model chains to transcription from there.
    // 'acoustic' のみ。トラックを抽出すると `acoustic` は満たされるが `speech_text` は未解決のまま残る。
    // そのため speech_text でもマッチさせると、抽出済み音声を返すまさにそのペイロードの中で、
    // アドバイザーが再び抽出を提案してしまっていた。まったく未処理の動画は（欠落に acoustic が
    // 含まれるので）引き続きマッチし、モデルはそこから書き起こしへつなげる。
    channels: ['acoustic'],
    toolName: ToolNames.OMNI_EXTRACT_AUDIO,
    reason: 'no audio-track evidence collected yet: extract the audio track',
  },
  {
    mediaType: 'audio',
    channels: ['speech_text'],
    toolName: ToolNames.OMNI_TRANSCRIBE_AUDIO,
    reason: 'no transcript collected yet: transcribe the audio',
  },
];

/**
 * Advisor mapping recall gaps to `nextPolicyActions` (M §9.4): only tools
 * that are BOTH registered in this session and opened to the model via
 * `modelAccess.enabled` are ever suggested — recall must not steer the
 * model into calls the media-policy gate would reject.
 *
 * 日本語
 * 想起時の欠落（gap）を `nextPolicyActions`（次に取るべきポリシー操作）に対応付けるアドバイザー
 * （M §9.4）。このセッションに登録済み、かつ `modelAccess.enabled` でモデルに開放されている、
 * の両方を満たすツールだけを提案する。想起がメディアポリシーのゲートに拒否される呼び出しへ
 * モデルを誘導してはならない。
 * 【補足】戻り値はクロージャ（関数）。MediaMemoryRecallService が想起結果ごとに呼び出し、
 * 欠落チャネルに応じた次の一手を返す。
 */
export function buildMediaMemoryRecallAdvisor(
  config: Config,
): MediaMemoryRecallAdvisor {
  const callable = (toolName: string): boolean =>
    config.getToolRegistry().getTool(toolName) !== undefined &&
    resolveMediaPolicyModelAccess(config, toolName).enabled;

  return ({ resourceId, mediaType, gap }) => {
    // Nothing can be gathered from a file that is gone.
    // 消えてしまったファイルからは何も集められない。
    if (gap.reason === 'artifact_unavailable') return [];
    // `partial_coverage` means sampled evidence already exists, and by
    // design it stays sampled: keyframes deliberately never report
    // complete visual coverage. Suggesting the step that produced it would
    // advise work that CANNOT close the gap, forever.
    // `partial_coverage` はサンプリングされた証拠がすでに存在することを意味し、設計上サンプリングの
    // ままにとどまる: キーフレームは意図的に視覚の完全網羅を報告しない。それを生んだステップを
    // 提案すると、欠落を決して埋められない作業をいつまでも勧めることになる。
    if (gap.reason === 'partial_coverage') return [];
    // 【補足】GAP_STEP を順に見て、メディア種別が一致し、欠落チャネルと重なり、
    // 呼び出し可能なツールだけを提案に加える。
    const actions: MediaMemoryNextPolicyAction[] = [];
    for (const step of GAP_STEP) {
      if (step.mediaType !== mediaType) continue;
      if (!gap.channels.some((c) => step.channels.includes(c))) continue;
      if (!callable(step.toolName)) continue;
      actions.push({
        toolName: step.toolName,
        resourceId,
        arguments: {},
        reason: step.reason,
      });
    }
    return actions;
  };
}

/**
 * Build the session recall service, or undefined when media memory is not
 * configured on this Config (omni off, initialize skipped, stub configs).
 *
 * 日本語
 * セッションの想起サービスを組み立てる。この Config にメディアメモリが設定されていない場合
 * （omni 無効、初期化がスキップされた、スタブの Config）は undefined を返す。
 * 【補足】omni のルートディレクトリは OmniObjectStore（storage.ts）から導出し、
 * 想起設定・セッションのリソースレジストリ・アドバイザーをサービスに渡す。
 */
export function createMediaMemoryRecallService(
  config: Config,
): MediaMemoryRecallService | undefined {
  const memoryConfig = config.getOmniMemoryConfig?.();
  if (!memoryConfig) return undefined;
  const omniRootDir = new OmniObjectStore(
    config.storage.getQwenDir(),
  ).getOmniRootDir();
  return new MediaMemoryRecallService(
    omniRootDir,
    memoryConfig.recall,
    config.getOmniMediaResourceRegistry(),
    { advise: buildMediaMemoryRecallAdvisor(config) },
  );
}

/**
 * Re-anchor a remembered file into this session (design M §9.2.1).
 *
 * A handle is only minted at delivery, and delivery needs the bytes — so a
 * file memory knows about but that is gone from disk had no way back into
 * a session, and its transcripts and keyframes were stranded. The same
 * friction hits an audit that does not want to re-deliver a 2.4 GB film
 * just to ask what work was recorded: without a handle, recall rejects
 * everything, and the natural next move (passing the filename as a
 * resourceId) is correctly refused.
 *
 * The user's own `@`-reference is the authorization here — the same
 * authorization a normal delivery carries — so this mints a handle from
 * the RECORDED identity without needing the bytes. Returns undefined when
 * memory is off or has never seen this locator.
 *
 * 日本語
 * 記憶済みのファイルをこのセッションに再アンカーする（設計 M §9.2.1）。
 *
 * ハンドルは配信時にしか発行されず、配信にはバイト列が必要。そのため、メモリは知っているが
 * ディスクから消えたファイルはセッションに戻る手段がなく、その書き起こしやキーフレームは宙に浮いていた。
 * 同じ不便さは、どんな作業が記録されたかを尋ねるためだけに 2.4 GB の映画を再配信したくない監査にも
 * 当てはまる: ハンドルが無いと想起はすべてを拒否し、自然な次の手（ファイル名を resourceId として
 * 渡す）も正しく拒否される。
 *
 * ここではユーザー自身の `@` 参照が認可になる（通常の配信が持つのと同じ認可）。したがって
 * バイト列を必要とせず、記録された（RECORDED）識別情報からハンドルを発行する。メモリが無効か、
 * このロケーターを一度も見たことがない場合は undefined を返す。
 * 【補足】戻り値の annotation は「【媒体资源】<ファイル名>：<handle>」形式のテキスト
 * （disclosure.ts の formatResourceHandleText）で、atCommandProcessor がプロンプトに添える。
 */
export function reanchorRememberedMedia(
  config: Config,
  absolutePath: string,
): Promise<{ resourceId: string; annotation: string } | undefined> {
  const memoryConfig = config.getOmniMemoryConfig?.();
  if (!memoryConfig) return Promise.resolve(undefined);
  const registry = config.getOmniMediaResourceRegistry?.();
  if (!registry) return Promise.resolve(undefined);
  const store = new OmniObjectStore(config.storage.getQwenDir());
  // 【補足】ファイルパスで記録済みのバインディングを探し、見つかればレジストリに bind して
  // 新しいセッションハンドル（resourceId）を得る。`...found.binding` はスプレッド構文で、
  // 記録済みバインディングの各プロパティをコピーしつつ fileRef と mediaType を上書きしている。
  return new MediaMemoryService(store.getOmniRootDir())
    .findBindingByFileRef(absolutePath)
    .then((found) => {
      if (!found) return undefined;
      const { resourceId } = registry.bind({
        ...found.binding,
        fileRef: absolutePath,
        mediaType: found.mediaType,
      });
      return {
        resourceId,
        annotation: formatResourceHandleText(
          path.basename(absolutePath),
          resourceId,
        ),
      };
    });
}
