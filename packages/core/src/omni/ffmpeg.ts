/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 外部コマンド ffmpeg / ffprobe の呼び出しラッパー。
//   - 存在チェック（isFfmpegAvailable / isFfprobeAvailable、起動時の assertOmniRuntimeDependencies）
//   - 変換実行（runFfmpeg: ポリシーツールのクリップ・縮小・音声抽出など）
//   - メタデータ取得（probeMediaMetadata: 幅・高さ・再生時間・フレームレート等）
// 主な呼び出し元: packages/core/src/config/config.ts（omni 有効時の依存チェック）、
// packages/core/src/omni/recognition.ts（メディア認識）、packages/core/src/omni/policy/tools/*。
// 子プロセスは execFile（シェルを介さない）で起動するので、ファイル名によるシェルインジェクションは起きない。

import { execFile, type ExecFileOptions } from 'node:child_process';
import path from 'node:path';
import { FatalConfigError } from '../utils/errors.js';

/**
 * Lightweight wrapper around execFile mirroring utils/pdf.ts execCommand.
 * Kept local to avoid exporting pdf.ts internals or importing shell-utils
 * (circular dependency risk in vitest mock environments).
 *
 * 日本語
 * utils/pdf.ts の execCommand に倣った、execFile の軽量ラッパー。pdf.ts の内部を export したり
 * shell-utils を import したりしないよう、ローカルに置いている（vitest のモック環境で循環依存の
 * 恐れがあるため）。
 * 【補足】コールバック形式の execFile を Promise に包んでいる。エラー時も reject せず、
 * 終了コード code（数値でなければ 1）を含めて resolve するので、呼び出し側は code で分岐する。
 */
function execCommand(
  command: string,
  args: string[],
  options: ExecFileOptions = {},
): Promise<{ stdout: string; stderr: string; code: number }> {
  return new Promise((resolve) => {
    execFile(
      command,
      args,
      { encoding: 'utf8', ...options },
      (error, stdout, stderr) => {
        if (error) {
          resolve({
            stdout: String(stdout ?? ''),
            stderr: String(stderr ?? ''),
            code: typeof error.code === 'number' ? error.code : 1,
          });
          return;
        }
        resolve({
          stdout: String(stdout ?? ''),
          stderr: String(stderr ?? ''),
          code: 0,
        });
      },
    );
  });
}

/** Availability cache: binary name → settled result or in-flight probe.
 * Concurrent callers share one probe subprocess per binary. */
// 利用可否のキャッシュ: バイナリ名 → 確定した結果、または実行中のプローブ。
// 同時に呼び出した側はバイナリごとに 1 つのプローブ用サブプロセスを共有する。
// 【補足】値の型 `boolean | Promise<boolean>` は「結果が確定済みなら boolean、確認中なら Promise」の
// ユニオン型。確認中に来た呼び出しは同じ Promise を await するので、`-version` は 1 回しか走らない。
const availabilityCache = new Map<string, boolean | Promise<boolean>>();

async function probeBinary(binary: string): Promise<boolean> {
  const cached = availabilityCache.get(binary);
  if (typeof cached === 'boolean') return cached;
  if (cached) return cached;

  const probe = (async () => {
    try {
      const { code } = await execCommand(binary, ['-version'], {
        timeout: 5000,
      });
      return code === 0;
    } catch {
      return false;
    }
  })().then(
    (result) => {
      availabilityCache.set(binary, result);
      return result;
    },
    () => {
      // Never cache a rejection — allow the next caller to retry.
      // reject はキャッシュしない — 次の呼び出し側が再試行できるようにする。
      availabilityCache.delete(binary);
      return false;
    },
  );

  availabilityCache.set(binary, probe);
  return probe;
}

/**
 * Check whether `ffmpeg` is available on PATH. Cached for the process
 * lifetime; concurrent callers share one probe subprocess.
 *
 * 日本語
 * `ffmpeg` が PATH 上で利用可能かを確認する。プロセスの生存期間中キャッシュされ、
 * 同時に呼び出した側は 1 つのプローブ用サブプロセスを共有する。
 */
export async function isFfmpegAvailable(): Promise<boolean> {
  return probeBinary('ffmpeg');
}

/**
 * Check whether `ffprobe` is available on PATH. Cached for the process
 * lifetime; concurrent callers share one probe subprocess.
 *
 * 日本語
 * `ffprobe` が PATH 上で利用可能かを確認する。プロセスの生存期間中キャッシュされ、
 * 同時に呼び出した側は 1 つのプローブ用サブプロセスを共有する。
 */
export async function isFfprobeAvailable(): Promise<boolean> {
  return probeBinary('ffprobe');
}

/** Reset availability caches. Used by tests only. （利用可否キャッシュをリセットする。テスト専用） */
export function resetFfmpegCachesForTests(): void {
  availabilityCache.clear();
}

/**
 * Omni runtime hard prerequisite: ffmpeg AND ffprobe must both be present
 * when the omni pipeline is enabled. Throws FatalConfigError with an
 * actionable message so startup fails fast instead of erroring midway
 * through the first video interaction.
 *
 * 日本語
 * omni 実行時の必須前提: omni パイプラインが有効なときは ffmpeg と ffprobe の両方が必要。
 * 対処方法の分かるメッセージ付きで FatalConfigError を投げるので、最初の動画操作の途中で
 * エラーになるのではなく、起動時にすぐ失敗する（fail fast）。
 * 【補足】呼び出し元: packages/core/src/config/config.ts（omni 有効時に動的 import して実行）。
 * Promise.all で 2 つのチェックを並行実行している。
 */
export async function assertOmniRuntimeDependencies(): Promise<void> {
  const [ffmpeg, ffprobe] = await Promise.all([
    isFfmpegAvailable(),
    isFfprobeAvailable(),
  ]);
  if (ffmpeg && ffprobe) return;
  const missing = [
    ...(ffmpeg ? [] : ['ffmpeg']),
    ...(ffprobe ? [] : ['ffprobe']),
  ].join(' and ');
  throw new FatalConfigError(
    `Omni multimodal support is enabled (omni.enabled / QWEN_CODE_ENABLE_OMNI=1) ` +
      `but ${missing} was not found on PATH. Install ffmpeg (e.g. ` +
      `"brew install ffmpeg" on macOS, "apt-get install ffmpeg" on Debian/Ubuntu) ` +
      `or disable omni support.`,
  );
}

/** Outcome of one ffmpeg run (see {@link runFfmpeg}). （ffmpeg 1 回分の実行結果。{@link runFfmpeg} を参照） */
export interface FfmpegRunResult {
  /** Process exit code (non-zero on failure, including timeout kill). （プロセスの終了コード。失敗時はタイムアウトによる kill を含め非 0） */
  code: number;
  /** Captured stderr (ffmpeg writes its diagnostics there). （取得した標準エラー出力。ffmpeg は診断情報をそこに書く） */
  stderr: string;
}

/**
 * Run ffmpeg with the given arguments. Never rejects — callers branch on
 * the exit code, and MUST check `signal?.aborted` explicitly afterwards
 * (an aborted run also surfaces as a non-zero code, but the two need
 * different error messages). `timeoutMs` kills the process when exceeded,
 * which likewise surfaces as a non-zero exit code.
 *
 * 日本語
 * 指定した引数で ffmpeg を実行する。決して reject しない — 呼び出し側は終了コードで分岐し、
 * その後で必ず `signal?.aborted` を明示的に確認しなければならない（中断された実行も非 0 の
 * コードとして現れるが、両者には別々のエラーメッセージが必要なため）。`timeoutMs` を超えると
 * プロセスを kill し、これも同様に非 0 の終了コードとして現れる。
 * 【補足】signal は中断シグナル（AbortSignal）。execFile に渡すと、abort 時に子プロセスが kill される。
 */
export async function runFfmpeg(
  args: string[],
  options?: { signal?: AbortSignal; timeoutMs?: number },
): Promise<FfmpegRunResult> {
  const { code, stderr } = await execCommand('ffmpeg', args, {
    // Transcodes are long-running; stderr carries progress lines, so give
    // it more headroom than the probe calls.
    // トランスコードは長時間かかり、stderr には進捗行が流れるので、プローブ呼び出しよりも
    // 大きなバッファの余裕を与える。
    // 【補足】`...(cond && { key: value })` は「条件が真のときだけプロパティを追加する」TS/JS の定番イディオム
    // （false をスプレッドしても何も追加されない）。
    maxBuffer: 16 * 1024 * 1024,
    ...(options?.timeoutMs !== undefined && { timeout: options.timeoutMs }),
    ...(options?.signal && { signal: options.signal }),
  });
  return { code, stderr };
}

/** Media metadata extracted via ffprobe (fields populated per modality). （ffprobe で取得したメディアメタデータ。モダリティごとに埋まるフィールドが異なる） */
export interface MediaProbeResult {
  /** Container/format name reported by ffprobe (e.g. "mov,mp4,m4a,..."). （ffprobe が報告するコンテナ／フォーマット名） */
  formatName?: string;
  /** Duration in milliseconds (video/audio), when reported. （再生時間のミリ秒。動画／音声で、報告された場合） */
  durationMs?: number;
  /** Width in pixels (video: first video stream; image: the image). （幅のピクセル数。動画は最初の映像ストリーム、画像はその画像） */
  width?: number;
  /** Height in pixels. （高さのピクセル数） */
  height?: number;
  /** Average frame rate (fps) of the first video stream (video only). （最初の映像ストリームの平均フレームレート。動画のみ） */
  frameRate?: number;
  /** Codec name of the primary stream for the modality. （そのモダリティの主ストリームのコーデック名） */
  codec?: string;
  /** Frame count of the primary video stream (image: >1 means animated —
   * GIF/APNG/animated WebP; absent when the container does not report it). */
  // 主映像ストリームのフレーム数（画像では 1 より大きければアニメーション — GIF/APNG/アニメーション
  // WebP。コンテナが報告しない場合は存在しない）。
  frameCount?: number;
  /** Overall bit rate in bits/second (format-level; audio/video). （全体のビットレート。bit/秒、フォーマットレベル、音声／動画） */
  bitRate?: number;
  /** Sample rate in Hz of the first audio stream (audio only). （最初の音声ストリームのサンプリングレート Hz。音声のみ） */
  sampleRateHz?: number;
  /** Channel count of the first audio stream (audio only). （最初の音声ストリームのチャンネル数。音声のみ） */
  channels?: number;
}

/** Parse an ffprobe rational like "30000/1001" (or plain "25") into fps. （"30000/1001"（または単なる "25"）のような ffprobe の分数表記を fps に変換する） */
// 【補足】例: "30000/1001" → 約 29.97。分母 0 や非数、0 以下は undefined。
function parseFrameRate(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const parts = raw.split('/');
  const num = Number(parts[0]);
  const den = parts.length > 1 ? Number(parts[1]) : 1;
  if (!Number.isFinite(num) || !Number.isFinite(den) || den === 0) {
    return undefined;
  }
  const fps = num / den;
  return Number.isFinite(fps) && fps > 0 ? fps : undefined;
}

/** Image containers/codecs that can hold more than one frame. Only these
 * warrant the decode-and-count fallback below — a plain JPEG/BMP without
 * nb_frames is single-frame by construction. */
// 複数フレームを持ちうる画像コンテナ／コーデック。下の「デコードして数える」フォールバックが
// 必要なのはこれらだけ — nb_frames の無い普通の JPEG/BMP は構造上単一フレーム。
function isAnimationCapableImage(
  formatName: string | undefined,
  codecName: string | undefined,
): boolean {
  const tokens = new Set([
    ...(formatName?.split(',').map((t) => t.trim()) ?? []),
    ...(codecName ? [codecName] : []),
  ]);
  return ['gif', 'webp', 'png', 'apng'].some((t) => tokens.has(t));
}

/**
 * Count an image stream's frames by decoding it (`-count_frames` →
 * `nb_read_frames`). The fallback for animation-capable containers whose
 * headers carry no frame count (animated WebP, APNG). Returns NaN when
 * counting fails or aborts — the caller's finite-and-positive guard then
 * omits frameCount; the image tools' sharp `pages` check remains as the
 * second, independent animated-input backstop.
 *
 * 日本語
 * 画像ストリームのフレーム数を、デコードして数える（`-count_frames` → `nb_read_frames`）。
 * ヘッダーにフレーム数を持たないアニメーション対応コンテナ（アニメーション WebP、APNG）向けの
 * フォールバック。数え損ねたり中断されたりした場合は NaN を返す — すると呼び出し側の
 * 「有限かつ正」のガードが frameCount を省略する。画像ツール側の sharp による `pages` チェックが、
 * 2 つ目の独立したアニメーション入力の防波堤として残る。
 */
async function countImageFrames(
  filePath: string,
  signal?: AbortSignal,
): Promise<number> {
  try {
    const { stdout, code } = await execCommand(
      'ffprobe',
      [
        '-v',
        'error',
        '-count_frames',
        '-select_streams',
        'v:0',
        '-show_entries',
        'stream=nb_read_frames',
        '-print_format',
        'json',
        filePath,
      ],
      {
        timeout: 15_000,
        maxBuffer: 4 * 1024 * 1024,
        ...(signal && { signal }),
      },
    );
    if (signal?.aborted || code !== 0) return NaN;
    const parsed = JSON.parse(stdout) as {
      streams?: Array<{ nb_read_frames?: string }>;
    };
    return Number(parsed.streams?.[0]?.nb_read_frames);
  } catch {
    return NaN;
  }
}

/**
 * Probe a local media file with ffprobe. Throws on non-zero exit or
 * unparseable output — the omni pipeline treats a failed probe as a
 * recognition failure (fail closed), not as "probably fine". Error
 * messages carry the file's basename only (they can reach model-visible
 * content). ffprobe handles images too (single video stream, no duration),
 * so the omni path needs no sharp dependency.
 *
 * 日本語
 * ローカルのメディアファイルを ffprobe で調べる。非 0 終了や解析できない出力では throw する —
 * omni パイプラインはプローブ失敗を「たぶん大丈夫」ではなく認識失敗（fail closed）として扱う。
 * エラーメッセージにはファイルのベース名だけを含める（モデルから見える内容に到達しうるため）。
 * ffprobe は画像も扱える（映像ストリーム 1 本、再生時間なし）ので、omni の経路は sharp に依存しない。
 * 【補足】呼び出し元: packages/core/src/omni/recognition.ts、policy/tools/clip-image.ts 等。
 * 戻り値は modality ごとに必要なフィールドだけを埋めた MediaProbeResult。
 */
export async function probeMediaMetadata(
  filePath: string,
  modality: 'image' | 'audio' | 'video',
  signal?: AbortSignal,
): Promise<MediaProbeResult> {
  const { stdout, code, stderr } = await execCommand(
    'ffprobe',
    [
      '-v',
      'error',
      '-print_format',
      'json',
      '-show_format',
      '-show_streams',
      filePath,
    ],
    { timeout: 15_000, maxBuffer: 4 * 1024 * 1024, ...(signal && { signal }) },
  );
  if (signal?.aborted) {
    throw new Error(`ffprobe aborted for ${path.basename(filePath)}`);
  }
  if (code !== 0) {
    throw new Error(
      `ffprobe failed (exit ${code}) for ${path.basename(filePath)}: ${stderr.slice(0, 300)}`,
    );
  }
  // 【補足】ffprobe の JSON 出力のうち、使うフィールドだけを型として宣言している（インライン型）。
  // ffprobe は数値の多くを文字列で返す（duration、bit_rate など）ので、後で Number() に変換する。
  let parsed: {
    format?: { format_name?: string; duration?: string; bit_rate?: string };
    streams?: Array<{
      codec_type?: string;
      codec_name?: string;
      width?: number;
      height?: number;
      avg_frame_rate?: string;
      r_frame_rate?: string;
      nb_frames?: string;
      sample_rate?: string;
      channels?: number;
      bit_rate?: string;
    }>;
  };
  try {
    parsed = JSON.parse(stdout);
  } catch {
    throw new Error(
      `ffprobe produced unparseable output for ${path.basename(filePath)}`,
    );
  }
  const videoStream = parsed.streams?.find((s) => s.codec_type === 'video');
  const audioStream = parsed.streams?.find((s) => s.codec_type === 'audio');
  const durationSeconds = Number(parsed.format?.duration);
  const durationMs =
    Number.isFinite(durationSeconds) && durationSeconds >= 0
      ? Math.round(durationSeconds * 1000)
      : undefined;
  const parsePositiveInt = (raw: string | undefined): number | undefined => {
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? Math.round(n) : undefined;
  };
  // Prefer the format-level bit rate; fall back to the primary stream's.
  // フォーマットレベルのビットレートを優先し、無ければ主ストリームのものにフォールバックする。
  // 【補足】`??` は null 合体演算子。左辺が null/undefined のときだけ右辺を使う（0 や '' は左辺のまま）。
  const bitRateFor = (stream?: { bit_rate?: string }): number | undefined =>
    parsePositiveInt(parsed.format?.bit_rate) ??
    parsePositiveInt(stream?.bit_rate);

  const base: MediaProbeResult = { formatName: parsed.format?.format_name };
  switch (modality) {
    case 'image': {
      // Animated images (GIF/APNG/animated WebP) report nb_frames on their
      // video stream; a single-frame image reports 1 or omits it. The token
      // estimator needs the real count — an animated GIF estimated as one
      // frame sails under the transport guard at ~1/300 of its real cost.
      // アニメーション画像（GIF/APNG/アニメーション WebP）は映像ストリームに nb_frames を報告し、
      // 単一フレームの画像は 1 を報告するか省略する。トークン見積もりには実際の数が必要 —
      // 1 フレームとして見積もったアニメーション GIF は、実コストの約 1/300 で転送ガードをすり抜けてしまう。
      let nbFrames = Number(videoStream?.nb_frames);
      if (
        !(Number.isFinite(nbFrames) && nbFrames > 0) &&
        isAnimationCapableImage(
          parsed.format?.format_name,
          videoStream?.codec_name,
        )
      ) {
        // Animation-capable container without a reported nb_frames:
        // ffprobe leaves it out for WebP and APNG (their headers carry no
        // frame count), so `missing` must not be read as `single-frame` —
        // that would fail OPEN through every animated-image gate (the D9
        // still-image exclusion and both image tools' refusals). Decode
        // the stream once to count the real frames.
        // nb_frames が報告されていないアニメーション対応コンテナ: ffprobe は WebP と APNG では
        // これを出さない（ヘッダーにフレーム数が無い）ので、「無い」を「単一フレーム」と読んでは
        // ならない — そう読むと、あらゆるアニメーション画像のゲート（D9 の静止画限定ルールと、
        // 両画像ツールの拒否処理）が fail OPEN（素通し）になる。ストリームを 1 回デコードして実フレーム数を数える。
        nbFrames = await countImageFrames(filePath, signal);
      }
      return {
        ...base,
        width: videoStream?.width,
        height: videoStream?.height,
        codec: videoStream?.codec_name,
        ...(Number.isFinite(nbFrames) && nbFrames > 0
          ? { frameCount: nbFrames }
          : {}),
      };
    }
    case 'audio': {
      const channels = audioStream?.channels;
      return {
        ...base,
        durationMs,
        codec: audioStream?.codec_name,
        bitRate: bitRateFor(audioStream),
        sampleRateHz: parsePositiveInt(audioStream?.sample_rate),
        ...(typeof channels === 'number' && channels > 0 ? { channels } : {}),
      };
    }
    case 'video':
    default:
      return {
        ...base,
        durationMs,
        width: videoStream?.width,
        height: videoStream?.height,
        frameRate:
          parseFrameRate(videoStream?.avg_frame_rate) ??
          parseFrameRate(videoStream?.r_frame_rate),
        codec: videoStream?.codec_name,
        bitRate: bitRateFor(videoStream),
      };
  }
}
