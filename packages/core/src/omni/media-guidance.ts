/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Progressive media understanding guidance (system-prompt layer).
 *
 * The delivery pipeline degrades media to fit transport/context limits and
 * discloses each transformation next to the media Part (decision D8). The
 * disclosures state WHAT was done; this module supplies the missing WHY
 * and the follow-up contract: degradation is a context-budget-driven
 * progressive-understanding strategy, the degraded delivery is an
 * overview/entry point rather than the complete content, and the model
 * should proactively fetch higher-fidelity / more complete evidence with
 * the media policy tools when the task needs it.
 *
 * Injected once per session as a STABLE system-prompt layer (see
 * client.ts getMainSessionSystemInstruction): the disclosure texts arrive
 * mid-conversation at unpredictable points, so per-delivery preambles
 * would repeat across three assembly sites (atCommandProcessor,
 * fileUtils, tool-result-media) and would still miss the reactive
 * server-reject swaps; one durable contract in the prompt covers all of
 * them. Kept as a leaf module (no pipeline imports) so prompt assembly
 * stays lightweight.
 *
 * 日本語
 * 段階的なメディア理解（progressive media understanding）のガイダンス（システムプロンプト層）。
 *
 * 配信パイプラインは転送・コンテキストの上限に収まるようメディアを劣化（縮小・切り出し等）させ、
 * 変換のたびにメディア Part の隣で開示（disclosure）する（決定 D8）。開示は「何をしたか」を述べる。
 * このモジュールは欠けている「なぜか」と、その後の約束事を補う: 劣化はコンテキスト予算に基づく
 * 段階的理解の戦略であり、劣化した配信は完全な内容ではなく概要・入口であること、そしてタスクが
 * 必要とするときはモデル自身がメディアポリシーツールでより高精細・より完全な証拠を能動的に
 * 取りに行くべきこと。
 *
 * セッションにつき 1 回、安定した（STABLE）システムプロンプト層として注入される
 * （client.ts の getMainSessionSystemInstruction を参照）。開示テキストは会話の途中の予測できない
 * 位置に届くので、配信ごとに前置きを付けると 3 つの組み立て箇所（atCommandProcessor、fileUtils、
 * tool-result-media）で重複し、しかもサーバー拒否に反応した差し替えはカバーできない。プロンプト内の
 * 1 つの永続的な約束事ならそれらすべてをカバーできる。プロンプト組み立てを軽量に保つため、
 * 末端（leaf）モジュール（パイプラインを import しない）にしている。
 */

// 【補足】このファイルの役割: buildOmniMediaGuidanceSection() で、システムプロンプトに入れる
// 「# Media Delivery (Progressive Understanding)」節の文字列を組み立てる。
// 呼び出し元: packages/core/src/core/client.ts（システムプロンプト組み立て時の mediaGuidance）。
// 節の中身は、開示マーカーの意味・メディア参照方法・想起（recall）ツールの案内・ポリシー説明・
// 有効なメディアツール一覧で構成され、設定に応じて一部が出し分けられる。

import type { Config } from '../config/config.js';
import { ToolNames } from '../tools/tool-names.js';
import { isOmniDeliveryActive } from './delivery-gate.js';
import { resolveMediaPolicyModelAccess } from './policy/model-access.js';
import {
  OMNI_DISCLOSURE_TEXT_PREFIX,
  OMNI_RESOURCE_HANDLE_TEXT_PREFIX,
  OMNI_RESOURCE_PATH_TEXT_PREFIX,
  OMNI_OMISSION_TEXT_PREFIX,
  OMNI_TRANSCRIPT_TEXT_PREFIX,
} from './disclosure.js';

/** One-line capability summaries for the model-callable media tools.
 * Deliberately terse: the full parameter schema ships with the tool
 * declaration; this list only tells the model WHEN to reach for each. */
// モデルが呼び出せるメディアツールの 1 行の機能要約。意図的に簡潔にしている: 完全なパラメーター
// スキーマはツール宣言とともに送られるので、この一覧はそれぞれを「いつ」使うべきかだけを伝える。
// 【補足】`ReadonlyArray<[string, string]>` は「[ツール名, 説明] のタプル」の読み取り専用配列。
// 下の文字列はプロンプトに埋め込まれるモデル向けテキストなので変更しないこと。
const MEDIA_TOOL_CAPABILITIES: ReadonlyArray<[string, string]> = [
  [
    ToolNames.OMNI_CLIP_VIDEO,
    'cut a specific time range out of a video (startSec/durationSec) — the primary way to inspect parts of a long video that were not delivered',
  ],
  [
    ToolNames.OMNI_UNDERSTAND_VIDEO_SEGMENTS,
    'understand a long video end to end: fixed-length segments described in parallel by an omni model, assembled into a time-labeled text summary',
  ],
  [
    ToolNames.OMNI_EXTRACT_KEYFRAMES,
    'extract still frames from a video (clip a range first to sample frames from a specific segment)',
  ],
  [
    ToolNames.OMNI_DOWNSCALE_VIDEO,
    're-encode a video at lower resolution / frame rate to fit transport limits',
  ],
  [
    ToolNames.OMNI_EXTRACT_AUDIO,
    'extract the audio track from a video for listening or transcription',
  ],
  [
    ToolNames.OMNI_TRANSCRIBE_AUDIO,
    'transcribe speech in an audio file to text',
  ],
  [
    ToolNames.OMNI_CAPTION_AUDIO,
    'describe an audio file semantically (speech gist, timbre, sound events, mood) — understanding, not verbatim transcription',
  ],
  [
    ToolNames.OMNI_CLIP_AUDIO,
    'cut a specific time range out of an audio file (startMs/durationMs)',
  ],
  [
    ToolNames.OMNI_DOWNSAMPLE_AUDIO,
    're-encode audio at a lower bitrate/sample rate',
  ],
  [ToolNames.OMNI_DOWNSAMPLE_IMAGE, 'shrink an image to a smaller resolution'],
  [ToolNames.OMNI_CONVERT_IMAGE, 'convert an image to another format'],
  [
    ToolNames.OMNI_CLIP_IMAGE,
    'crop a pixel rectangle (x/y/width/height) out of an image',
  ],
  [
    ToolNames.OMNI_CAPTION_IMAGE,
    'describe an image with a VL model under a custom prompt, turning visual content into text',
  ],
  [
    ToolNames.OMNI_OCR_IMAGE,
    'extract the text visible in an image (OCR), with automatic language detection',
  ],
];

/**
 * Model-facing descriptions of the configured fixed policies, in the order
 * they run (priority desc, id asc — the orchestrator's own ordering), each
 * a single bullet. A policy contributes only when its config carries a
 * `description`; policies without one stay silent. Empty when no policy is
 * described, so the guidance section omits the block entirely.
 *
 * This lets the active preprocessing contract (e.g. the token threshold
 * below which a video is delivered un-degraded, and how to stay under it)
 * be authored right next to the policy in settings — like a tool
 * description — and flow into the prompt automatically, rather than being
 * restated in this module.
 *
 * 日本語
 * 設定済みの固定ポリシーについてのモデル向け説明を、実行順（priority の降順、id の昇順 —
 * オーケストレーター自身の順序）に、それぞれ 1 項目の箇条書きとして返す。ポリシーは設定に
 * `description` がある場合だけ寄与し、無いものは何も出さない。説明付きのポリシーが 1 つもなければ
 * 空配列を返し、ガイダンス節はそのブロック全体を省略する。
 *
 * これにより、有効な前処理の約束事（例: 動画を劣化させずに配信するトークンしきい値と、その下に
 * 収める方法）を、ツール説明のように設定内のポリシーの隣に書いておき、このモジュールで言い直す
 * ことなく自動的にプロンプトへ流し込める。
 */
function collectPolicyDescriptions(config: Config): string[] {
  const policies = config.getOmniProcessingConfig?.()?.fixedPolicies;
  if (!policies) return [];
  return (
    [...policies]
      .sort((a, b) => b.priority - a.priority || a.id.localeCompare(b.id))
      .map((p) => p.description)
      // 【補足】`(d): d is string` は型ガード付きの filter。結果の型が string[] に絞り込まれる。
      .filter((d): d is string => typeof d === 'string' && d.length > 0)
  );
}

/**
 * Build the progressive media understanding section for the system
 * prompt, or `null` when omni delivery is inactive (no disclosures will
 * ever reach the model, so the contract would be noise).
 *
 * The tool list only names tools whose
 * `omni.processing.policyTools.<name>.modelAccess.enabled` is true —
 * directing the model at tools the scheduler would reject teaches it a
 * dead end. With no tools enabled, the section instead instructs the
 * model to state what evidence is missing rather than extrapolate.
 *
 * 日本語
 * システムプロンプト用の段階的メディア理解の節を組み立てる。omni 配信が無効なら `null` を返す
 * （開示がモデルに届くことはないので、約束事はノイズになるだけ）。
 *
 * ツール一覧には `omni.processing.policyTools.<name>.modelAccess.enabled` が true のツールだけを
 * 載せる。スケジューラーが拒否するツールにモデルを誘導すると、行き止まりを教えることになるため。
 * 有効なツールが 1 つもない場合は、代わりに「推測で補うのではなく、どの証拠が欠けているかを
 * 明言せよ」とモデルに指示する。
 */
export function buildOmniMediaGuidanceSection(config: Config): string | null {
  if (!isOmniDeliveryActive(config)) return null;

  const enabledTools = MEDIA_TOOL_CAPABILITIES.filter(
    ([name]) => resolveMediaPolicyModelAccess(config, name).enabled,
  );

  // How the model references delivered media. Emitted in BOTH recall modes:
  // a 【媒体路径】 / 【媒体资源】 marker rides every memory-known delivery,
  // and the media tools below take a path/handle regardless of recall mode,
  // so the model needs this to use them. (Its absence in sideQuery mode left
  // the stale per-tool schema text as the model's only instruction.)
  // 配信されたメディアをモデルがどう参照するか。想起（recall）モードがどちらでも出力する:
  // 【媒体路径】 / 【媒体资源】 マーカーはメモリが把握しているすべての配信に付き、下のメディアツールは
  // 想起モードに関係なくパス／ハンドルを受け取るので、モデルがツールを使うにはこれが必要。
  // （sideQuery モードでこれが無かったときは、古いツールごとのスキーマ文がモデル唯一の指示になっていた。）
  // 【補足】【媒体路径】は「メディアパス」、【媒体资源】は「メディアリソース」を意味する中国語のマーカー。
  const referenceGuidance = `
- ${OMNI_RESOURCE_PATH_TEXT_PREFIX}<absolute path>: how a local file you read is referenced. The path is shown VERBATIM — byte-for-byte the real on-disk path — so you can re-read it or point the media tools at it directly.
- ${OMNI_RESOURCE_HANDLE_TEXT_PREFIX}<name>：<handle>: how media with no path you can see (tool results, URLs, recalled memory) is referenced — <handle> is an opaque session handle.
- Pass whichever reference you were shown to the media tools below: an absolute path as \`inputPath\`, an opaque session handle as \`resourceId\`.`;

  // The active recall tool is the ONE consumer that is mode-specific: it is
  // deferred (surfaces via ToolSearch), so without this the model can receive
  // 【媒体路径】 / 【媒体资源】 markers and — told by the rest of this section
  // to gather evidence with the policy tools — reprocess from scratch what
  // memory already holds. Only stated when recall.mode is 'active': in
  // sideQuery mode the harness injects recalled memory itself and the model
  // must not call it.
  // 有効な想起ツールは、モードに依存する唯一の利用箇所。これは遅延ロード（ToolSearch 経由で表に出る）
  // なので、これが無いとモデルは 【媒体路径】 / 【媒体资源】 マーカーを受け取り、この節の残りの部分に
  // 「ポリシーツールで証拠を集めよ」と言われて、メモリがすでに持っているものをゼロから処理し直して
  // しまう。recall.mode が 'active' のときだけ記載する。sideQuery モードではハーネス自身が想起した
  // メモリを注入するので、モデルはこのツールを呼んではならない。
  const recallGuidance =
    config.getOmniMemoryConfig?.()?.recall.mode === 'active'
      ? `
- BEFORE reprocessing media (extracting frames, transcribing, clipping), call \`${ToolNames.OMNI_RECALL_MEDIA_MEMORY}\` with that <ref>: earlier sessions may already have produced the transcript, keyframes or excerpt you need, and it returns instantly. It also reports honest gaps — which channels were never processed — and can suggest which tool closes them.`
      : '';

  // Active preprocessing contract, authored per policy in settings and
  // collected here (like tool descriptions): each configured policy that
  // carries a `description` explains what it does / when it triggers, so
  // the model can work with the pipeline (e.g. shrink a clip under the
  // native-delivery token threshold) instead of guessing at it.
  // 有効な前処理の約束事。設定でポリシーごとに書かれ、ここで（ツール説明のように）集められる:
  // `description` を持つ設定済みポリシーは、それぞれ何をするか／いつ発動するかを説明する。これにより
  // モデルは推測するのではなく、パイプラインと協調して動ける（例: クリップをネイティブ配信の
  // トークンしきい値以下に縮める）。
  const policyDescriptions = collectPolicyDescriptions(config);
  const policyGuidance =
    policyDescriptions.length > 0
      ? `

The media reaching you is shaped by these automatic preprocessing policies (they run in this order):
${policyDescriptions.map((d) => `- ${d}`).join('\n')}`
      : '';

  // 【補足】有効ツールがあれば「証拠が足りなければツールで自分で取りに行け」＋ツール一覧、
  // 無ければ「観測できなかった部分を明言せよ」という指示に切り替える。
  const toolGuidance =
    enabledTools.length > 0
      ? `- When the task needs evidence beyond what was delivered — later time ranges, finer visual detail, more frames, a fuller transcript — do not stop at the delivered subset: fetch the evidence yourself with the media tools below, then read the produced file(s) to bring them into context. Work in targeted excerpts (a specific time range or region at a time) so each request stays within limits, and iterate until you have seen enough to complete the task.
- Available media tools:
${enabledTools.map(([name, capability]) => `  - ${name}: ${capability}`).join('\n')}`
      : `- No media tools are enabled in this session. When the delivered evidence does not cover what the task needs, say explicitly which part of the media you could not observe instead of extrapolating from the delivered subset.`;

  // 【補足】最終的な節の本文。テンプレートリテラル（バッククォート文字列）で上の部品を埋め込んでいる。
  // ここはモデルに送られるプロンプト本文そのものなので、文言を変えるとモデルの振る舞いが変わる。
  return `# Media Delivery (Progressive Understanding)

Media files in this session reach you through a preprocessing pipeline that must fit them into transport and context-window limits. Large or long media is therefore delivered in reduced form on purpose: this is a progressive-understanding strategy — you first get an affordable overview, then fetch the specific higher-fidelity evidence the task needs. Every transformation is disclosed in a text part placed immediately BEFORE the media it describes:

- ${OMNI_DISCLOSURE_TEXT_PREFIX}<file>: the adjacent media is a degraded derivative (clipped, downscaled, resampled, or keyframes); the marker states exactly what was reduced.
- ${OMNI_OMISSION_TEXT_PREFIX}<file>: the media could not be delivered at all; the notice stands in its place.
- ${OMNI_TRANSCRIPT_TEXT_PREFIX}<file>: text derived from the media (e.g. a speech transcript), possibly delivered instead of the media itself.
${referenceGuidance}${recallGuidance}

Interpret delivered media under this contract:

- A degraded delivery is an OVERVIEW or entry point, not the complete content. The original file on disk is untouched and remains fully available for further processing.
- Never conclude that content outside the delivered portion does not exist, and never present conclusions drawn from a partial delivery as covering the whole file. Read each disclosure quantitatively: a clip marker covering [0s–600s] of a 4882s video means 4282s exist that you have NOT seen; a keyframe marker tells you which timestamps you actually saw.${policyGuidance}
${toolGuidance}`;
}
