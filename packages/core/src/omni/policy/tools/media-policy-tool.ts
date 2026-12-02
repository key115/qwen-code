/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: omni（マルチモーダル）のメディアポリシーツール群
// （clip-video.ts、downsample-image.ts、caption-audio.ts など同ディレクトリの各ツール）が
// 共通で使う基底クラスとユーティリティをまとめたもの。
// - BaseMediaPolicyTool / BaseMediaPolicyToolInvocation: 全ツールの親クラス（権限・スキーマ射影・検証）
// - 入出力パラメータの検証（validateMediaPolicyIoParams / assertMediaPolicyIo）
// - タイムアウト・設定の読み出し（resolvePolicyToolTimeoutMs / resolvePolicyToolSettings）
// - 出力ファイル名の生成（policyOutputFileName）と成功/失敗 ToolResult の組み立て
// 各ツールは packages/core/src/config/config.ts で Omni 有効時に遅延 import で登録され、
// packages/core/src/omni/policy/orchestrator.ts（固定ポリシー実行）や、modelAccess で公開された場合は
// モデルからの Tool Calling によって実行される。

import fs from 'node:fs/promises';
import path from 'node:path';
import type { FunctionDeclaration } from '@google/genai';
import type {
  MediaPolicyToolDescriptor,
  ToolArtifact,
  ToolArtifactKind,
  ToolResult,
} from '../../../tools/tools.js';
import type { Kind } from '../../../tools/tools.js';
import {
  BaseDeclarativeTool,
  BaseToolInvocation,
} from '../../../tools/tools.js';
import type { PermissionDecision } from '../../../permissions/types.js';
import { ToolErrorType } from '../../../tools/tool-error.js';
import { getErrorMessage } from '../../../utils/errors.js';
import { SchemaValidator } from '../../../utils/schemaValidator.js';
import { projectMediaPolicyToolDeclaration } from '../model-access.js';
import { isPlainRecord } from '../types.js';
import type { MediaPolicyToolConfigView } from '../types.js';

/** Re-exported for the many tool modules that already import the config
 * view from here; the definition lives in types.ts.
 *
 * 日本語
 * 設定ビュー型をここから import している多数のツールモジュールのために再エクスポートする。
 * 定義本体は types.ts にある。
 * 【補足】`export type { ... }` は型だけの再エクスポートで、実行時の JS には何も残らない（verbatimModuleSyntax 対応）。 */
export type { MediaPolicyToolConfigView };

/** Default transcode timeout when `policyTools.<tool>.runtime.timeoutMs`
 * is not configured (mapping doc §6).
 * （`policyTools.<tool>.runtime.timeoutMs` が未設定のときの変換処理のデフォルトタイムアウト（マッピング文書 §6）。
 * 600_000 ms = 10 分。数値リテラルの `_` は桁区切りで値には影響しない。） */
export const DEFAULT_POLICY_TOOL_TIMEOUT_MS = 600_000;

/** Parameters every media-policy degradation tool shares: one input file,
 * one harness-injected output directory (the invocation's staging dir —
 * the tool's ONLY permitted output location). `inputPath` is guaranteed
 * present by the time an invocation is built: fixed-policy calls always
 * carry it, and gated model/client calls that passed `resourceId` instead
 * had it resolved by the call gate (model-access.ts) before validation.
 *
 * 日本語
 * すべてのメディアポリシー劣化（degradation）ツールが共有するパラメータ: 入力ファイル 1 つと、
 * ハーネスが注入する出力ディレクトリ 1 つ（呼び出しごとのステージングディレクトリで、ツールが書き込んでよい
 * 唯一の場所）。呼び出し（invocation）が構築される時点で `inputPath` は必ず存在する: 固定ポリシーの
 * 呼び出しは常にこれを持ち、`resourceId` を渡したゲート付きのモデル/クライアント呼び出しは、検証前に
 * 呼び出しゲート（model-access.ts）がそれを `inputPath` に解決済みだからである。 */
export interface MediaPolicyIoParams {
  /** Absolute path of the source media file. （元メディアファイルの絶対パス。） */
  inputPath: string;
  /** Absolute path of the directory the tool must write into. （ツールが書き込む先ディレクトリの絶対パス。） */
  outputDir: string;
}

/** JSON-schema fragments for the shared io parameters. `resourceId` is
 * the model-facing alternative to `inputPath` (memory design M §5.2):
 * the model references delivered media by its opaque session handle and
 * the call gate resolves the handle to the real locator. (A 【媒体路径】
 * annotation for a model-visible local file shows the ABSOLUTE PATH instead
 * of a handle — that goes in `inputPath`; the gate also accepts it as a
 * `resourceId` and reverses it, but `inputPath` is the direct route.)
 *
 * 日本語
 * 共有 io パラメータ用の JSON Schema 断片。`resourceId` はモデル向けの `inputPath` の代替手段
 * （メモリ設計 M §5.2）: モデルは配信済みメディアを不透明なセッションハンドルで参照し、呼び出しゲートが
 * そのハンドルを実際の所在（locator）に解決する。（モデルから見えるローカルファイルの【媒体路径】注記では
 * ハンドルの代わりに絶対パスが表示される — それは `inputPath` に渡す。ゲートは `resourceId` として渡されても
 * 受け付けて逆変換するが、`inputPath` が直接の経路である。）
 * 【補足】`as const` を付けるとオブジェクト全体が readonly のリテラル型になり、各ツールのスキーマに
 * スプレッド（`...MEDIA_POLICY_IO_SCHEMA_PROPERTIES`）で埋め込まれる。inputPath は required に入れず、
 * 「どちらか一方」は validateMediaPolicyIoParams() で検査する。 */
export const MEDIA_POLICY_IO_SCHEMA_PROPERTIES = {
  inputPath: {
    type: 'string',
    description:
      'Absolute path of the source media file — including the path shown ' +
      'in a 【媒体路径】 annotation for a local file you read. Provide ' +
      'exactly one of inputPath or resourceId.',
  },
  resourceId: {
    type: 'string',
    description:
      'Opaque session media handle (the media-<n>-<hex> form from a ' +
      '【媒体资源】 annotation or a recall result) naming the source media. ' +
      'When the annotation instead shows an absolute path, pass that path ' +
      'as inputPath. Provide exactly one of inputPath or resourceId.',
  },
  outputDir: {
    type: 'string',
    description:
      'Absolute path of an existing directory the output file is written into; it is not created automatically.',
  },
} as const;

/** Read `omni.processing.policyTools.<toolName>.runtime.timeoutMs`
 * leniently; anything absent or malformed resolves to the default.
 *
 * 日本語
 * `omni.processing.policyTools.<toolName>.runtime.timeoutMs` を寛容に読み出す。存在しない・不正な値は
 * すべてデフォルト値になる。
 * 【補足】設定は生のユーザー入力なので例外を投げず、正の有限数のときだけ採用する。 */
export function resolvePolicyToolTimeoutMs(
  config: MediaPolicyToolConfigView,
  toolName: string,
): number {
  // 【補足】getOmniPolicyToolsSettings?.() はメソッド自体が無い場合（テスト用の空ビュー `{}`）に
  // undefined を返すオプショナル呼び出し。Java の null チェックを 1 式で書いたものに相当する。
  const entry = config.getOmniPolicyToolsSettings?.()?.[toolName];
  const runtime =
    isPlainRecord(entry) && isPlainRecord(entry['runtime'])
      ? entry['runtime']
      : undefined;
  const timeoutMs = runtime?.['timeoutMs'];
  return typeof timeoutMs === 'number' &&
    Number.isFinite(timeoutMs) &&
    timeoutMs > 0
    ? timeoutMs
    : DEFAULT_POLICY_TOOL_TIMEOUT_MS;
}

/**
 * Read `omni.processing.policyTools.<toolName>.settings` leniently. The
 * map is raw settings input (values may be null tombstones or malformed),
 * so anything non-conforming reads as "no defaults" rather than throwing
 * mid-run.
 *
 * 日本語
 * `omni.processing.policyTools.<toolName>.settings` を寛容に読み出す。このマップは生の設定入力
 * （値が null の墓標（tombstone）や不正な形の場合もある）なので、形式に合わないものは実行中に例外を
 * 投げるのではなく「デフォルトなし」として扱う。
 * 【補足】各ツールはこの戻り値から自分の既定値（例: maxSecondsPerClip、maxEdge）を読み取る。
 */
export function resolvePolicyToolSettings(
  config: MediaPolicyToolConfigView,
  toolName: string,
): Record<string, unknown> {
  const entry = config.getOmniPolicyToolsSettings?.()?.[toolName];
  const settings = isPlainRecord(entry) ? entry['settings'] : undefined;
  return isPlainRecord(settings) ? settings : {};
}

/**
 * Shared wall-clock budget for tools that may run MORE than one ffmpeg
 * pass (copy→aac audio fallback, scene→uniform sampling fallback): each
 * pass receives the time REMAINING, so the invocation's total transcode
 * time stays within the configured `runtime.timeoutMs` instead of
 * timeoutMs × passes. The first call returns the full budget
 * (deterministic — the clock starts at that call, not at construction);
 * later calls return what is left, floored at 1ms so runFfmpeg still
 * receives a positive timeout and the exhausted pass fails fast.
 *
 * 日本語
 * ffmpeg を複数回実行しうるツール（音声の copy→aac フォールバック、シーン検出→等間隔サンプリングの
 * フォールバック）のための、共有の実時間（wall-clock）予算。各パスには「残り時間」が渡されるので、
 * 1 回の呼び出しの変換時間の合計は timeoutMs × パス数ではなく、設定された `runtime.timeoutMs` 以内に収まる。
 * 最初の呼び出しは予算全体を返す（決定的: 時計は構築時ではなく最初の呼び出し時に動き出す）。以降の呼び出しは
 * 残り時間を返し、下限は 1ms とする。これで runFfmpeg は常に正のタイムアウトを受け取り、予算を使い切った
 * パスはすぐに失敗する。
 * 【補足】戻り値はクロージャ（関数）で、deadline をキャプチャして状態を保持する。
 * 使用例: downscale-video.ts / extract-keyframes.ts / caption-audio.ts で
 * `const remainingTimeoutMs = createPolicyToolTimeoutBudget(ms)` とし、各 ffmpeg 実行・リクエスト時に呼ぶ。
 */
export function createPolicyToolTimeoutBudget(totalMs: number): () => number {
  let deadline: number | undefined;
  return () => {
    const now = Date.now();
    // 【補足】`??=` は「左辺が null/undefined のときだけ代入」する演算子。初回呼び出し時にのみ締め切りを確定する。
    deadline ??= now + totalMs;
    return Math.max(1, deadline - now);
  };
}

/**
 * Convert a runtime.timeoutMs into sharp's whole-second `timeout()` unit,
 * rounding up and flooring at 1s so a small-but-positive budget still
 * bounds libvips instead of disabling the timeout (sharp treats 0 as
 * "no limit"). The ffmpeg tools get the same bound via runFfmpeg's
 * process timeout.
 *
 * 日本語
 * runtime.timeoutMs を sharp の `timeout()` が使う秒単位（整数）に変換する。切り上げ、かつ下限を 1 秒とする。
 * これにより小さいが正の予算でも libvips の処理時間を制限でき、タイムアウトが無効化されることがない
 * （sharp は 0 を「無制限」と解釈する）。ffmpeg 系ツールは runFfmpeg のプロセスタイムアウトで同じ制限を受ける。
 * 【補足】sharp は Node.js の画像処理ライブラリ（内部で C ライブラリ libvips を使う）。
 */
export function sharpTimeoutSeconds(timeoutMs: number): number {
  return Math.max(1, Math.ceil(timeoutMs / 1000));
}

/**
 * Base invocation for media-policy tools. These invocations spawn
 * ffmpeg/sharp and WRITE files (with overwrite) at the caller-chosen
 * `outputDir`, so they are side-effecting: a model-origin call must be
 * confirmation-gated like Write/Edit rather than inherit the read-only
 * `'allow'` default. The fixed-policy path is unaffected — the scheduler
 * skips the permission flow entirely for `fixed_policy` origin, and the
 * orchestrator pins `outputDir` to the invocation's staging directory.
 *
 * 日本語
 * メディアポリシーツールの基底呼び出し（invocation）クラス。これらの呼び出しは ffmpeg/sharp を起動し、
 * 呼び出し元が選んだ `outputDir` にファイルを書き込む（上書きあり）ため、副作用がある: モデル起点の呼び出しは
 * 読み取り専用ツールの `'allow'` デフォルトを継承するのではなく、Write/Edit と同様に確認ゲートを通さなければ
 * ならない。固定ポリシーの経路には影響しない — スケジューラーは `fixed_policy` 起点では権限フローを丸ごと
 * スキップし、オーケストレーターは `outputDir` を呼び出しのステージングディレクトリに固定する。
 * 【補足】ジェネリクス `<TParams extends object>` は Java の `<T extends Object>` に近い型パラメータ境界。
 * 固定ポリシーの権限スキップは packages/core/src/core/coreToolScheduler.ts の `fixed_policy` 判定を参照。
 */
export abstract class BaseMediaPolicyToolInvocation<
  TParams extends object,
> extends BaseToolInvocation<TParams, ToolResult> {
  // 【補足】'ask' を返すことで、モデルからの呼び出し時にユーザー確認（または AUTO モード分類器の判定）を要求する。
  override getDefaultPermission(): Promise<PermissionDecision> {
    return Promise.resolve('ask');
  }
}

/**
 * Base class for omni media-policy tools (real DeclarativeTools — the
 * orchestrator executes them through the ordinary scheduler path, and
 * Stage B's modelAccess can open them to the model).
 *
 * `mediaPolicyDescriptor` is abstract: every subclass MUST declare its
 * descriptor — that code-level fact is what the modelAccess gate and the
 * orchestrator key off.
 *
 * 日本語
 * omni メディアポリシーツールの基底クラス（本物の DeclarativeTool である — オーケストレーターは通常の
 * スケジューラー経路でこれらを実行し、Stage B の modelAccess はこれらをモデルに公開できる）。
 *
 * `mediaPolicyDescriptor` は abstract: すべてのサブクラスは自身の記述子（descriptor）を必ず宣言しなければ
 * ならない — modelAccess ゲートとオーケストレーターは、このコード上の事実をキーにして動作する。
 * 【補足】サブクラス一覧: 同ディレクトリの OmniClipVideoTool、OmniDownsampleImageTool、OmniCaptionAudioTool など。
 */
export abstract class BaseMediaPolicyTool<
  TParams extends MediaPolicyIoParams,
> extends BaseDeclarativeTool<TParams, ToolResult> {
  // 【補足】TypeScript のコンストラクタ引数に `protected readonly` を付けると、
  // 同名フィールドの宣言と代入を自動で行う（パラメータプロパティ）。Java の「フィールド宣言＋this.x = x」の省略形。
  constructor(
    name: string,
    displayName: string,
    description: string,
    kind: Kind,
    parameterSchema: unknown,
    /** Config view feeding the modelAccess declaration projection and the
     * subclasses' timeout/settings resolution; tools constructed without
     * one (tests, embedders) declare their native schema unchanged and use
     * built-in defaults.
     * （modelAccess による宣言の射影と、サブクラスのタイムアウト/設定解決に使う設定ビュー。
     * これなしで構築されたツール（テストや組み込み利用者）は元のスキーマをそのまま宣言し、組み込みデフォルトを使う。
     * 【補足】実運用では config.ts から Config インスタンス（this）が渡される。） */
    protected readonly configView: MediaPolicyToolConfigView = {},
  ) {
    super(name, displayName, description, kind, parameterSchema);
  }

  // 【補足】サブクラスに記述子の実装を強制する抽象ゲッター。親 BaseDeclarativeTool では undefined を返す実装がある。
  abstract override get mediaPolicyDescriptor(): MediaPolicyToolDescriptor;

  /** Memoized projection result, keyed on the settings-object identity it
   * was computed from ({@link schema}).
   * （メモ化した射影結果。計算元となった設定オブジェクトの同一性（参照）をキーにする（{@link schema} 参照）。） */
  private projectedSchema?: {
    settings: unknown;
    declaration: FunctionDeclaration;
  };

  /**
   * Model-visible declaration (decision D6): the single projection point
   * every declaration surface reads — the native schema minus
   * `modelAccess.lockedArguments` keys, narrowed to
   * `modelAccess.parameterSchema` when configured, with the optional
   * description override applied. Validation deliberately does NOT use
   * this projection (see {@link validateToolParams}).
   *
   * The projection is pure over (native schema, settings object), and the
   * config stores one normalized settings object per initialize() — so the
   * result is memoized on that object's identity, and a re-initialize
   * (which swaps the object) recomputes naturally.
   *
   * 日本語
   * モデルに見せる宣言（決定事項 D6）: すべての宣言公開面が読む唯一の射影点。元のスキーマから
   * `modelAccess.lockedArguments` のキーを除き、`modelAccess.parameterSchema` が設定されていればそれに絞り込み、
   * 任意の説明文の上書きを適用したもの。検証（validation）は意図的にこの射影を使わない
   * （{@link validateToolParams} 参照）。
   *
   * 射影は（元スキーマ, 設定オブジェクト）に対して純粋（同じ入力なら同じ結果）で、設定は initialize() ごとに
   * 正規化された設定オブジェクトを 1 つ保持する — そのため結果はそのオブジェクトの同一性でメモ化され、
   * 再 initialize（オブジェクトが差し替わる）があれば自然に再計算される。
   * 【補足】射影の実体は packages/core/src/omni/policy/model-access.ts の projectMediaPolicyToolDeclaration()。
   */
  override get schema(): FunctionDeclaration {
    // 【補足】`!==` による参照比較なので、設定が再読み込みされて別オブジェクトになった時だけ再計算される。
    const settings = this.configView.getOmniPolicyToolsSettings?.();
    if (!this.projectedSchema || this.projectedSchema.settings !== settings) {
      this.projectedSchema = {
        settings,
        declaration: projectMediaPolicyToolDeclaration(this.configView, {
          name: this.name,
          description: this.description,
          parametersJsonSchema: this.parameterSchema,
          operatorOnlyParams: this.mediaPolicyDescriptor.operatorOnlyParams,
        }),
      };
    }
    return this.projectedSchema.declaration;
  }

  /**
   * Validate against the tool's NATIVE parameter schema, never the
   * model-visible `schema` getter: Stage B's modelAccess projection makes
   * `schema` a narrowed view (lockedArguments removed), while validation
   * must keep accepting the harness-injected arguments the projection
   * hides (policy design §9.4).
   *
   * 日本語
   * モデルに見せる `schema` ゲッターではなく、ツールの「元の」パラメータスキーマに対して検証する:
   * Stage B の modelAccess 射影は `schema` を絞り込んだビュー（lockedArguments を除いたもの）にするが、
   * 検証は射影が隠したハーネス注入の引数も引き続き受け付けなければならない（ポリシー設計 §9.4）。
   * 【補足】スキーマ検証（型・必須）→ 値レベル検証（validateToolParamValues）の 2 段階。エラー文字列 or null を返す。
   */
  override validateToolParams(params: TParams): string | null {
    const errors = SchemaValidator.validate(this.parameterSchema, params);
    if (errors) {
      return errors;
    }
    return this.validateToolParamValues(params);
  }

  /** Every media-policy tool shares the io params; tools with extra
   * value-level rules override this and layer them on top.
   * （すべてのメディアポリシーツールは io パラメータを共有する。値レベルの追加ルールを持つツールは
   * これをオーバーライドし、その上に独自ルールを重ねる。） */
  protected override validateToolParamValues(params: TParams): string | null {
    return validateMediaPolicyIoParams(params);
  }

  /**
   * The other half of the Write/Edit permission posture these tools adopt:
   * without this override, the AUTO-mode classifier sees the empty-string
   * sentinel (`Arguments: {}`) and its path-based block rules can never
   * fire on a model-origin call. Project exactly the fields those rules
   * key on — the two filesystem paths carry no secrets.
   *
   * 日本語
   * これらのツールが採用する Write/Edit 相当の権限方針のもう半分: このオーバーライドが無いと、AUTO モードの
   * 分類器は空文字列の番兵値（`Arguments: {}`）しか見られず、パスに基づくブロックルールがモデル起点の呼び出しで
   * 発火できない。それらのルールがキーにするフィールドだけをちょうど射影する — 2 つのファイルシステムパスは
   * 秘密情報を含まない。
   */
  override toAutoClassifierInput(params: TParams): Record<string, unknown> {
    return { inputPath: params.inputPath, outputDir: params.outputDir };
  }
}

/** Longest source stem kept in a generated output name: long enough to
 * stay recognizable, short enough that a deep outputDir plus a variant
 * suffix cannot approach the filesystem's per-component limit.
 * （生成する出力名に残す元ファイル名の語幹（stem）の最大長: 識別できる程度に長く、深い outputDir と
 * バリアント接尾辞を足してもファイルシステムのパス要素ごとの上限（一般に 255 バイト）に近づかない程度に短く。） */
const MAX_OUTPUT_STEM_LENGTH = 48;

/**
 * Build a self-describing output filename for a policy artifact.
 *
 * These tools used to write fixed names (`clip.mp4`, `downsampled.jpg`,
 * `transcript.txt`). Under fixed-policy orchestration that is safe: every
 * invocation gets its own staging directory. But `modelAccess` lets a
 * caller pick a PERSISTENT `outputDir`, and there two calls collide — the
 * second silently destroys the first artifact. Observed in a real
 * multi-session run: a clip cut on day one was overwritten by a different
 * clip on day three, and the commentary written against the first clip
 * silently began describing the wrong footage.
 *
 * The name carries the two axes that actually distinguish artifacts: the
 * SOURCE it came from, and — where the operation has one — a natural
 * VARIANT (a clip's time range, a frame's index). Same source and same
 * variant deliberately resolve to the same name: re-running one operation
 * replaces its own output with identical bytes, which is idempotent
 * rather than destructive.
 *
 * Residual case, documented rather than defended against: one operation
 * run twice on one source with DIFFERENT tuning and no natural variant —
 * two downscales at different heights — still resolves to one name and
 * the later result supersedes. That is an operation superseding itself,
 * not one artifact destroying an unrelated one.
 *
 * 日本語
 * ポリシー成果物（artifact）のための、自己説明的な出力ファイル名を組み立てる。
 *
 * これらのツールは以前は固定名（`clip.mp4`、`downsampled.jpg`、`transcript.txt`）で書き込んでいた。
 * 固定ポリシーのオーケストレーションでは安全だった: 呼び出しごとに専用のステージングディレクトリがあるため。
 * しかし `modelAccess` では呼び出し元が「永続的な」`outputDir` を選べ、そこでは 2 回の呼び出しが衝突し、
 * 2 回目が 1 回目の成果物を黙って破壊する。実際の複数セッションの実行で観測された例: 1 日目に切り出した
 * クリップが 3 日目に別のクリップで上書きされ、最初のクリップに対して書かれた解説が、黙って別の映像を
 * 説明する状態になった。
 *
 * 名前には成果物を実際に区別する 2 つの軸を含める: 由来する「元ファイル（SOURCE）」と、操作に自然な
 * 「バリアント（VARIANT）」がある場合はそれ（クリップの時間範囲、フレームの番号など）。同じ元ファイルかつ
 * 同じバリアントは意図的に同じ名前になる: 同じ操作の再実行は自分の出力を同一バイトで置き換えるだけなので、
 * 破壊的ではなく冪等（idempotent）である。
 *
 * 防御はせず文書化に留める残存ケース: 同じ元ファイルに対して、自然なバリアントを持たない同一操作を
 * 「異なるチューニング」で 2 回実行した場合 — 例えば異なる高さへの 2 回のダウンスケール — は同じ名前に
 * なり、後の結果が優先される。これは操作が自分自身を上書きするだけで、無関係な成果物を壊すわけではない。
 * 【補足】このコメントは内容上 policyOutputFileName() の説明だが、直後に policyOutputStem() の JSDoc と
 * 定義が並んでいるため位置が離れている（【推測】後から policyOutputStem() が切り出されて間に入った）。生成例: `/x/My Video.mov` + operation 'clip' + variant '90s+75s' + '.mp4'
 * → `My-Video-clip-90s+75s.mp4`。
 */
/**
 * The sanitized source stem that {@link policyOutputFileName} prefixes onto
 * every artifact derived from `inputPath`. Exposed so a tool can reconstruct
 * the exact prefix of its own outputs (e.g. to count prior artifacts of one
 * source on disk) without duplicating the sanitization rule.
 *
 * 日本語
 * {@link policyOutputFileName} が `inputPath` から派生するすべての成果物の先頭に付ける、無害化（sanitize）
 * 済みの元ファイル語幹。ツールが自分の出力の正確な接頭辞を再構成できるよう公開している（例: ディスク上に
 * ある同じ元ファイル由来の過去成果物を数える）。無害化ルールを重複実装せずに済む。
 * 【補足】呼び出し元の例: clip-video.ts（同じ元動画の既存クリップ数を数えるソフト予算に使用）。
 */
export function policyOutputStem(inputPath: string): string {
  const raw = path.basename(inputPath, path.extname(inputPath));
  // Collapse anything outside a conservative portable set (`+` is kept:
  // it is portable everywhere and appears in this scheme's own variants,
  // e.g. a clip's `123s+40s`, so derived artifacts of a clip keep a stem
  // that still round-trips). The stem comes
  // from user-supplied media names (spaces, quotes, CJK, shell
  // metacharacters) and is about to become a real path component.
  //
  // 日本語
  // 保守的な可搬文字集合以外の文字はまとめて置き換える（`+` は残す: どこでも可搬であり、この命名方式自身の
  // バリアント、例えばクリップの `123s+40s` に現れるので、クリップから派生した成果物の語幹が往復しても
  // 崩れない）。語幹はユーザーが付けたメディア名（空白、引用符、CJK 文字、シェルのメタ文字）に由来し、
  // これから実際のパス要素になる。
  // 【補足】処理: ①許可外の連続文字を `-` に置換 ②先頭/末尾の `-` を除去 ③48 文字に切り詰め
  // ④空になったら 'media'。例: `会議 録画.mp4` → 'media'。
  return (
    raw
      .replace(/[^A-Za-z0-9._+-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, MAX_OUTPUT_STEM_LENGTH) || 'media'
  );
}

// 【補足】出力ファイル名 `<stem>-<operation>[-<variant>]<extension>` を返す（詳しい設計意図は
// policyOutputStem() の上にある長い JSDoc を参照）。
export function policyOutputFileName(params: {
  /** Source the artifact was derived from. （成果物の派生元ファイル。） */
  inputPath: string;
  /** Operation label, e.g. 'clip', 'audio', 'keyframe'. （操作のラベル。例: 'clip'、'audio'、'keyframe'。） */
  operation: string;
  /** Distinguishing detail within the operation, e.g. '90s+75s', '0007'. （操作内で区別するための詳細。例: '90s+75s'、'0007'。） */
  variant?: string;
  /** Extension WITH the leading dot, e.g. '.mp4'. （先頭のドットを含む拡張子。例: '.mp4'。） */
  extension: string;
}): string {
  const stem = policyOutputStem(params.inputPath);
  const variant = params.variant ? `-${params.variant}` : '';
  return `${stem}-${params.operation}${variant}${params.extension}`;
}

/** Shared structural validation for the io params (schema has already
 * checked types/required-ness). Returns an error message or null.
 * `inputPath` is checked for presence here rather than in the schema's
 * `required` list: the model-facing alternative is `resourceId`, which
 * the call gate resolves into `inputPath` BEFORE validation — so a
 * missing inputPath at this point means the caller supplied neither.
 *
 * 日本語
 * io パラメータの共通の構造検証（型・必須の有無はスキーマで検査済み）。エラーメッセージまたは null を返す。
 * `inputPath` の存在はスキーマの `required` ではなくここで検査する: モデル向けの代替手段は `resourceId` で、
 * 呼び出しゲートが検証の「前に」それを `inputPath` に解決する — したがってこの時点で inputPath が無いのは、
 * 呼び出し元がどちらも指定しなかったことを意味する。 */
export function validateMediaPolicyIoParams(
  params: MediaPolicyIoParams,
): string | null {
  // 【補足】型上は inputPath: string（必須）だが実行時には欠けうるため、`as string | undefined` で
  // 型を広げてから undefined 比較している（型の嘘を明示的に検査する TypeScript の常套手段）。
  if ((params.inputPath as string | undefined) === undefined) {
    return (
      'provide exactly one of inputPath (absolute path) or resourceId ' +
      '(opaque session media handle)'
    );
  }
  if (!path.isAbsolute(params.inputPath)) {
    return `inputPath must be an absolute path (got ${JSON.stringify(params.inputPath)})`;
  }
  if (!path.isAbsolute(params.outputDir)) {
    return `outputDir must be an absolute path (got ${JSON.stringify(params.outputDir)})`;
  }
  return null;
}

/**
 * Execution-time io checks (validateToolParams is synchronous, so
 * filesystem state is asserted here): the input must be an existing
 * REGULAR file (lstat — a symlink is refused, the tool must never read
 * through a link planted in its input position) and the output directory
 * an existing real directory. Returns the input size in bytes.
 *
 * Input errors name only the file's basename: these messages reach the
 * model, and a resourceId-resolved call must not leak the real locator
 * the handle stands in for (M §5.2) — the basename matches the
 * displayName the model already saw at delivery. `outputDir` errors keep
 * the full path (the caller chose it).
 *
 * 日本語
 * 実行時の io 検査（validateToolParams は同期関数なので、ファイルシステムの状態はここで確認する）: 入力は
 * 既存の「通常ファイル」でなければならず（lstat を使う — シンボリックリンクは拒否する。ツールは入力位置に
 * 仕込まれたリンクを辿って読んではならない）、出力ディレクトリは既存の実ディレクトリでなければならない。
 * 入力サイズ（バイト）を返す。
 *
 * 入力のエラーはファイルのベース名（basename）だけを示す: これらのメッセージはモデルに届くため、resourceId で
 * 解決された呼び出しが、ハンドルが表す実際の所在を漏らしてはならない（M §5.2）— ベース名は配信時にモデルが
 * すでに見た displayName と一致する。`outputDir` のエラーはフルパスを残す（呼び出し元が選んだものなので）。
 * 【補足】lstat はリンク自体の情報を返す（stat はリンク先を辿る）。各ツールの execute() の冒頭で呼ばれ、
 * 例外は mediaPolicyToolFailure() で ToolResult に変換される。
 */
export async function assertMediaPolicyIo(
  params: MediaPolicyIoParams,
): Promise<{ inputSizeBytes: number }> {
  let inputStat;
  try {
    inputStat = await fs.lstat(params.inputPath);
  } catch {
    throw new Error(`input file not found: ${path.basename(params.inputPath)}`);
  }
  if (!inputStat.isFile()) {
    throw new Error(
      `input is not a regular file: ${path.basename(params.inputPath)}`,
    );
  }
  let outStat;
  try {
    outStat = await fs.lstat(params.outputDir);
  } catch {
    throw new Error(`output directory not found: ${params.outputDir}`);
  }
  if (!outStat.isDirectory()) {
    throw new Error(`output path is not a real directory: ${params.outputDir}`);
  }
  return { inputSizeBytes: inputStat.size };
}

/** Compact human-readable byte count for disclosure texts ("8.2MB",
 * "0.9MB", "2GB", "180MB", "512KB").
 * （開示テキスト用の簡潔で人間が読めるバイト数表記。小数第 1 位で丸め、`.0` は省く。） */
export function formatBytesShort(bytes: number): string {
  const trim = (n: number): string =>
    (Math.round(n * 10) / 10).toString().replace(/\.0$/, '');
  if (bytes >= 1024 ** 3) return `${trim(bytes / 1024 ** 3)}GB`;
  if (bytes >= 1024 ** 2) return `${trim(bytes / 1024 ** 2)}MB`;
  if (bytes >= 1024) return `${trim(bytes / 1024)}KB`;
  return `${bytes}B`;
}

/** "立体声" / "单声道" / "N声道" for disclosure texts (leading space so
 * an unknown channel count renders as nothing).
 * （開示テキスト用の「立体声（ステレオ）」/「单声道（モノラル）」/「N声道（N チャンネル）」表記。
 * 先頭に空白を付けるので、チャンネル数が不明な場合は何も表示されない。
 * 【補足】開示テキストは中国語で書かれており、文字列リテラルはモデル/ユーザーに表示される値そのもの。） */
export function describeChannels(channels: number | undefined): string {
  if (channels === undefined) return '';
  if (channels === 1) return ' 单声道';
  if (channels === 2) return ' 立体声';
  return ` ${channels}声道`;
}

/** Uniform error ToolResult for a failed policy-tool execution. （ポリシーツールの実行失敗を表す統一形式のエラー ToolResult。
 * 【補足】llmContent はモデル向け、returnDisplay は UI 表示向け、error はスケジューラーが失敗判定に使う。） */
export function mediaPolicyToolError(message: string): ToolResult {
  return {
    llmContent: `Error: ${message}`,
    returnDisplay: message,
    error: { message, type: ToolErrorType.EXECUTION_FAILED },
  };
}

/** Shared catch-tail: turn whatever a policy tool threw into the uniform
 * error ToolResult.
 * （共通の catch 末尾処理: ポリシーツールが投げたものを何であれ統一形式のエラー ToolResult に変換する。
 * 【補足】`error: unknown` は Java の Throwable と違い何でも投げられる JS の仕様に対応した型。） */
export function mediaPolicyToolFailure(error: unknown): ToolResult {
  return mediaPolicyToolError(getErrorMessage(error));
}

/** Uniform "ffmpeg failed" message: exit code, the action underway, the
 * input's basename (never its full path), and the stderr tail.
 * （統一形式の「ffmpeg 失敗」メッセージ: 終了コード、実行中だった処理、入力のベース名（フルパスは決して
 * 出さない）、stderr の末尾（最後の 500 文字）。） */
export function ffmpegFailureMessage(
  run: { code: number | null; stderr: string },
  action: string,
  inputPath: string,
): string {
  return `ffmpeg failed (exit ${run.code}) ${action} ${path.basename(inputPath)}: ${run.stderr.slice(-500)}`;
}

/**
 * Successful policy-tool result: a model-facing summary plus the absolute
 * output path, and exactly one lossy media artifact whose
 * `metadata.omniDisclosure` carries the disclosure text the orchestrator
 * validates and delivers adjacent to the media (decision D8).
 *
 * 日本語
 * ポリシーツールの成功結果: モデル向けの要約と出力の絶対パス、そして非可逆（lossy）なメディア成果物を
 * ちょうど 1 つ含む。その `metadata.omniDisclosure` には開示テキストが入り、オーケストレーターがそれを検証して
 * メディアのすぐ隣に配信する（決定事項 D8）。
 * 【補足】「開示（disclosure）」は、元メディアからどう劣化させたか（例: 解像度を縮小した、切り出した）を
 * モデルに正直に伝えるための文。モデルが劣化版を原本と誤解しないようにする。
 */
export function mediaPolicyToolSuccess(args: {
  outputDir: string;
  outputFileName: string;
  artifactKind: ToolArtifactKind;
  title: string;
  mimeType: string;
  sizeBytes: number;
  disclosure: string;
  /** `metadata.omniRole` label (e.g. 'transcript' for the §6.2 transcript
   * protocol); omitted for plain media derivatives.
   * （`metadata.omniRole` のラベル（例: §6.2 の文字起こしプロトコル用の 'transcript'）。通常のメディア派生物では省略する。） */
  role?: string;
}): ToolResult {
  const outputPath = path.join(args.outputDir, args.outputFileName);
  const artifact: ToolArtifact = {
    kind: args.artifactKind,
    storage: 'workspace',
    title: args.title,
    // Relative to the invocation's staging directory — the orchestrator
    // resolves and re-validates containment before promotion.
    // （呼び出しのステージングディレクトリからの相対パス — オーケストレーターは昇格（promotion）前に
    // パスを解決し、ディレクトリ内に収まっていることを再検証する。）
    workspacePath: args.outputFileName,
    mimeType: args.mimeType,
    sizeBytes: args.sizeBytes,
    metadata:
      args.role === undefined
        ? { omniDisclosure: args.disclosure }
        : { omniDisclosure: args.disclosure, omniRole: args.role },
  };
  return {
    llmContent:
      `${args.title}: ${args.disclosure}\n` +
      `Output file: ${outputPath}\n` +
      'Use read_file with this absolute path to inspect the result.',
    returnDisplay: args.disclosure,
    artifacts: [artifact],
  };
}
