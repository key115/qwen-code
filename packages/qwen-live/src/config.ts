/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Configuration: environment first, `~/.qwen-live/config.json` as fallback,
 * built-in defaults last. Hand-rolled validation — the surface is small and
 * a schema library would be the package's only heavy dependency.
 *
 * 日本語
 * 設定の解決順序: 環境変数が最優先、次に `~/.qwen-live/config.json`、最後に組み込みの既定値。
 * 検証は手書きで行う。設定項目が少なく、スキーマライブラリ（zod 等）を入れるとそれが
 * このパッケージ唯一の重い依存になってしまうため。
 */

// 【補足】このファイルの役割:
// - qwen-live デーモンの設定（LiveConfig）を環境変数・config.json・既定値から組み立てて検証する。
// - 主な呼び出し元: packages/qwen-live/src/index.ts の main() が loadConfig() の結果を
//   new LiveDaemon(...)（packages/qwen-live/src/daemon.ts）に渡す。
// - 不正な値は「黙って既定値に戻す」のではなく、どのキー/環境変数が悪いかを示す Error を投げる方針。
//   index.ts がその message を表示して終了コード 1 で終了する。
// - 例外: language は resolveLiveLanguage()、memory は resolveMemoryConfig()（memory/config.ts）に委譲する。
// - テスト: packages/qwen-live/src/config.test.ts

import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { getStableLiveDiscoveryBaseDir } from './host/discovery.js';
import { isScreenDisplayId } from './host/screen-display.js';
import { resolveMemoryConfig, type MemoryConfig } from './memory/config.js';
import type { LiveLanguage } from './i18n/messages.js';
import { resolveLiveLanguage } from './language-preferences.js';

/**
 * One backend the live call can drive. `name` is what the voice model sees
 * (session_create's `backend` arg); it becomes the scoping prefix for
 * jobRefs and permission requestIds, so it must not contain ':'.
 *
 * 日本語
 * Live 通話から操作できるバックエンド 1 件分。`name` は音声モデルから見える名前
 * （session_create ツールの `backend` 引数）で、jobRef や権限リクエスト ID のスコープ用プレフィックス
 * にもなるため ':' を含んではならない。
 * 【補足】判別可能なユニオン型（discriminated union）。`kind` の値で 2 種類の形を区別する:
 * - 'qwen-code': 稼働中の `qwen serve`（HTTP サーバー）に baseUrl で接続する
 * - 'acp': command/args で子プロセスを起動し ACP（Agent Client Protocol）で通信する
 * `if (backend.kind === 'acp')` と書くと TypeScript がその分岐内で型を自動的に絞り込む
 * （Java の sealed interface + instanceof パターンに近い）。
 */
export type BackendConfig =
  | {
      name: string;
      kind: 'qwen-code';
      baseUrl: string;
      token?: string;
      isDefault: boolean;
    }
  | {
      name: string;
      kind: 'acp';
      command: string;
      args: string[];
      env: Record<string, string>;
      cwd?: string;
      isDefault: boolean;
    };

// 【補足】視覚入力の設定型。source は画面キャプチャかカメラか、mode は
// 'on-demand'（必要な時だけスナップショット）か 'live-feed'（一定 fps で連続送信）か。
// VisualResolution は 'native'（元の解像度そのまま）か幅・高さの指定。
// Exclude<T, 'native'> はユニオンから 'native' を除いた型で、ライブ用/カメラ用は native 不可を型で表す。
export type VisualInputSource = 'screen' | 'camera';
export type VisualInputMode = 'on-demand' | 'live-feed';
export type VisualResolution = 'native' | { width: number; height: number };

export interface VisualInputConfig {
  source: VisualInputSource;
  mode: VisualInputMode;
  screenDisplayId?: string;
  fps: number;
  cameraResolution: Exclude<VisualResolution, 'native'>;
  cameraSnapshotResolution: VisualResolution;
  liveResolution: Exclude<VisualResolution, 'native'>;
  snapshotResolution: VisualResolution;
}

// 【補足】プロアクティブ（能動的）監視の設定。ユーザーの依頼なしに画面/音声を定期評価し、
// タイマーや条件監視を行う機能（packages/qwen-live/src/proactive/ 配下）で使われる【推測】。
export interface ProactiveConfig {
  enabled: boolean;
  monitor: {
    sessionRecycleEvals: number;
  };
  scheduler: {
    evalIntervalSec: number;
    /** Legacy config field; no longer limits active monitors. （旧来の設定項目。現在はアクティブなモニター数を制限しない） */
    maxConcurrentTasks?: number;
    maxFailuresPerTask: number;
    repeat: {
      cooldownSec: number;
      maxWaitTtsSec: number;
      clearBufferOnResume: boolean;
    };
  };
  vision: {
    fps: number;
    windowSizeSec: number;
    minEvalDurationSec: number;
  };
  audio: {
    windowSizeSec: number;
    minEvalDurationSec: number;
  };
}

export interface LiveConfig {
  language?: LiveLanguage;
  realtime: {
    endpoint: string;
    apiKey: string;
    model: string;
    voice?: string;
  };
  /** Every configured backend; exactly one is the default. （設定されたすべてのバックエンド。ちょうど 1 つが既定） */
  backends: BackendConfig[];
  /** Default working directory for handoff-created sessions. （ハンドオフで作られるセッションの既定作業ディレクトリ） */
  defaultCwd?: string;
  /** Data root: session logs live in `<dataDir>/sessions`. （データのルート。セッションログは `<dataDir>/sessions` に置かれる） */
  dataDir: string;
  /** Where the Host discovery file lives (`~/.qwen` for the shipped Host). （Host 用ディスカバリーファイルの置き場所。同梱 Host では `~/.qwen`） */
  discoveryDir: string;
  /** Global shortcut advertised to the Host. （Host に通知するグローバルショートカット） */
  shortcut?: string;
  /** Visual source, acquisition mode, and capture quality settings. （視覚入力の取得元・取得モード・キャプチャ品質の設定） */
  visualInput: VisualInputConfig;
  /** Background perception and timer monitoring. （バックグラウンドでの知覚とタイマー監視） */
  proactive: ProactiveConfig;
  memory: MemoryConfig;
  /** Fixed listen port; 0 (default) lets the kernel pick. （固定の待ち受けポート。0（既定）なら OS カーネルが空きポートを選ぶ） */
  port: number;
}

// 【補足】既定値と検証範囲の定数。realtime は DashScope（Alibaba Cloud）の Realtime API、
// DEFAULT_SERVE_URL は qwen-code バックエンド（`qwen serve`）の既定 URL。
// BACKEND_NAME_PATTERN は英数字で始まる最大 32 文字（英数字・_・-）で、':' を含まないことを保証する。
const DEFAULT_REALTIME_ENDPOINT = 'https://dashscope.aliyuncs.com';
const DEFAULT_REALTIME_MODEL = 'qwen3.5-omni-plus-realtime';
const DEFAULT_VISUAL_FPS = 1;
const MIN_VISUAL_FPS = 0.1;
const MAX_VISUAL_FPS = 10;
const DEFAULT_LIVE_WIDTH = 1280;
const DEFAULT_LIVE_HEIGHT = 720;
const MIN_VISUAL_WIDTH = 160;
const MAX_LIVE_WIDTH = 3840;
const MAX_SNAPSHOT_WIDTH = 7680;
const MIN_VISUAL_HEIGHT = 120;
const MAX_LIVE_HEIGHT = 2160;
const MAX_SNAPSHOT_HEIGHT = 4320;
const DEFAULT_SERVE_URL = 'http://127.0.0.1:4170';
const BACKEND_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/i;
export const DEFAULT_PROACTIVE_CONFIG: ProactiveConfig = {
  enabled: true,
  monitor: {
    sessionRecycleEvals: 60,
  },
  scheduler: {
    evalIntervalSec: 2,
    maxFailuresPerTask: 3,
    repeat: {
      cooldownSec: 3,
      maxWaitTtsSec: 30,
      clearBufferOnResume: true,
    },
  },
  vision: {
    fps: 1,
    windowSizeSec: 10,
    minEvalDurationSec: 0,
  },
  audio: {
    windowSizeSec: 60,
    minEvalDurationSec: 0,
  },
};

// 【補足】config.json を読み込み、JSON オブジェクトとして返す。ファイルが無ければ {}（設定なし）。
// 読めない・JSON として不正・オブジェクトでない場合は、パス付きのエラーを投げる。
function readConfigFile(path: string): Record<string, unknown> {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (error) {
    // Only a genuinely missing file means "no config". Anything else
    // (EACCES, EISDIR, EIO) must surface, or the later missing-key error
    // would point the user at a file that already contains the key.
    // 本当にファイルが存在しない（ENOENT）場合だけを「設定なし」とみなす。それ以外（EACCES 権限不足、
    // EISDIR ディレクトリ、EIO 入出力エラー）は表に出す。そうしないと、後段の「キーが無い」エラーが、
    // 実際にはそのキーを含んでいるファイルをユーザーに指し示してしまう。
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw new Error(
      `Could not read config file ${path}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  // Editors commonly save JSON with a UTF-8 BOM; JSON.parse rejects it.
  // エディタは JSON を UTF-8 BOM 付きで保存することが多いが、JSON.parse は BOM を受け付けないので除去する。
  if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1);
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed))
      return parsed as Record<string, unknown>;
    throw new Error('not an object');
  } catch (error) {
    throw new Error(
      `Invalid config file ${path}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}

// 【補足】値が空白以外を含む文字列ならトリムして返し、それ以外（空文字・非文字列）は undefined。
// `str(env[...]) ?? str(file[...]) ?? 既定値` の形で「環境変数 → ファイル → 既定値」の優先順を表現する。
// `??`（Null 合体演算子）は左辺が null/undefined のときだけ右辺を使う（空文字 '' では切り替わらない点が || と異なる）。
function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

/** Shell-style expansion of a leading `~` to the user's home directory. （先頭の `~` をシェルと同様にホームディレクトリへ展開する） */
function expandTilde(value: string): string {
  if (value === '~') return homedir();
  if (value.startsWith('~/') || value.startsWith('~\\')) {
    return join(homedir(), value.slice(2));
  }
  return value;
}

// 【補足】パス用の str()。トリムに加えて先頭の `~` を展開する。
function pathStr(value: unknown): string | undefined {
  const trimmed = str(value);
  return trimmed === undefined ? undefined : expandTilde(trimmed);
}

// 【補足】待ち受けポートを決める。QWEN_LIVE_PORT 環境変数 → config.json の "port" → 0（自動割り当て）。
// 範囲は 0〜65535 の整数。不正値は起動させずにエラーにする。
function resolvePort(
  env: Record<string, string | undefined>,
  file: Record<string, unknown>,
  configPath: string,
): number {
  const envPort = str(env['QWEN_LIVE_PORT']);
  if (envPort !== undefined) {
    const port = Number(envPort);
    if (!Number.isInteger(port) || port < 0 || port > 65_535) {
      throw new Error(`Invalid QWEN_LIVE_PORT: ${envPort}`);
    }
    return port;
  }
  const filePort = file['port'];
  if (filePort === undefined) return 0;
  // Accept the natural JSON spelling ("port": 4171) as well as a string.
  // Any other type (true, [4171], {}) is a config mistake and must not
  // silently boot on a kernel-picked ephemeral port.
  // JSON として自然な書き方（"port": 4171 のような数値）と文字列の両方を受け付ける。
  // それ以外の型（true、[4171]、{}）は設定ミスであり、カーネルが選んだ一時ポートで
  // 黙って起動してはならない。
  const portRaw =
    typeof filePort === 'number'
      ? String(filePort)
      : typeof filePort === 'string'
        ? filePort.trim()
        : undefined;
  const port = portRaw ? Number(portRaw) : NaN;
  if (!Number.isInteger(port) || port < 0 || port > 65_535) {
    throw new Error(
      `Invalid "port" in ${configPath}: ${JSON.stringify(filePort)}`,
    );
  }
  return port;
}

// 【補足】視覚入力のフレームレート（fps）。QWEN_LIVE_VISUAL_FPS → visualInput.fps → 既定 1。
// 0.1〜10 の有限数でなければエラー。エラーメッセージには値の出どころ（環境変数かファイルか）を含める。
function resolveVisualFps(
  env: Record<string, string | undefined>,
  visualInput: Record<string, unknown>,
  configPath: string,
): number {
  const envFps = str(env['QWEN_LIVE_VISUAL_FPS']);
  const raw = envFps ?? visualInput['fps'];
  if (raw === undefined) return DEFAULT_VISUAL_FPS;
  const fps =
    typeof raw === 'number'
      ? raw
      : typeof raw === 'string' && raw.trim()
        ? Number(raw)
        : NaN;
  if (!Number.isFinite(fps) || fps < MIN_VISUAL_FPS || fps > MAX_VISUAL_FPS) {
    const source =
      envFps === undefined
        ? `"visualInput.fps" in ${configPath}`
        : 'QWEN_LIVE_VISUAL_FPS';
    throw new Error(
      `Invalid ${source}: ${JSON.stringify(raw)} (expected ${MIN_VISUAL_FPS}-${MAX_VISUAL_FPS})`,
    );
  }
  return fps;
}

// 【補足】解像度指定を解析する。受け付ける形式:
// - 'native'（allowNative が true のときのみ）
// - 文字列 "1280x720"（大文字 X も可）
// - オブジェクト { width: 1280, height: 720 }
// 幅・高さは最小（160x120）〜引数で渡す最大値の整数でなければエラー。raw が undefined なら fallback。
function parseVisualResolution(
  raw: unknown,
  source: string,
  allowNative: boolean,
  fallback: VisualResolution,
  maximumWidth: number,
  maximumHeight: number,
): VisualResolution {
  if (raw === undefined) return fallback;
  if (allowNative && raw === 'native') return 'native';
  let width: unknown;
  let height: unknown;
  if (typeof raw === 'string') {
    const match = /^(\d+)x(\d+)$/iu.exec(raw.trim());
    width = match?.[1] === undefined ? undefined : Number(match[1]);
    height = match?.[2] === undefined ? undefined : Number(match[2]);
  } else if (isRecordLike(raw)) {
    width = raw['width'];
    height = raw['height'];
  }
  if (
    !Number.isInteger(width) ||
    Number(width) < MIN_VISUAL_WIDTH ||
    Number(width) > maximumWidth ||
    !Number.isInteger(height) ||
    Number(height) < MIN_VISUAL_HEIGHT ||
    Number(height) > maximumHeight
  ) {
    throw new Error(
      `Invalid ${source}: ${JSON.stringify(raw)} (expected ${
        allowNative ? '"native" or ' : ''
      }WIDTHxHEIGHT)`,
    );
  }
  return { width: Number(width), height: Number(height) };
}

// 【補足】visualInput 設定全体を組み立てる。各項目は「環境変数 → config.json の visualInput.* → 既定値」。
// screenDisplayId は環境変数の上書きがなく、既定は 'primary'（メインディスプレイ）または表示 UUID。
// strictObject() で未知のキー（タイプミス等）を拒否する。
function resolveVisualInput(
  env: Record<string, string | undefined>,
  file: Record<string, unknown>,
  configPath: string,
): VisualInputConfig {
  const visualInput = strictObject(
    file['visualInput'],
    'visualInput',
    configPath,
    [
      'source',
      'mode',
      'screenDisplayId',
      'fps',
      'cameraResolution',
      'cameraSnapshotResolution',
      'liveResolution',
      'snapshotResolution',
    ],
  );
  const screenDisplayId =
    visualInput['screenDisplayId'] === undefined
      ? 'primary'
      : visualInput['screenDisplayId'];
  if (!isScreenDisplayId(screenDisplayId)) {
    throw new Error(
      `Invalid "visualInput.screenDisplayId" in ${configPath}: expected "primary" or a display UUID`,
    );
  }
  const source =
    str(env['QWEN_LIVE_VISUAL_SOURCE']) ?? visualInput['source'] ?? 'screen';
  if (source !== 'screen' && source !== 'camera') {
    throw new Error(
      `Invalid visual input source: ${JSON.stringify(source)} (expected "screen" or "camera")`,
    );
  }
  const mode =
    str(env['QWEN_LIVE_VISUAL_MODE']) ?? visualInput['mode'] ?? 'on-demand';
  if (mode !== 'on-demand' && mode !== 'live-feed') {
    throw new Error(
      `Invalid visual input mode: ${JSON.stringify(mode)} (expected "on-demand" or "live-feed")`,
    );
  }
  const cameraEnvironment = str(env['QWEN_LIVE_CAMERA_RESOLUTION']);
  const cameraSnapshotEnvironment = str(
    env['QWEN_LIVE_CAMERA_SNAPSHOT_RESOLUTION'],
  );
  const liveEnvironment = str(env['QWEN_LIVE_VISUAL_LIVE_RESOLUTION']);
  const snapshotEnvironment = str(env['QWEN_LIVE_VISUAL_SNAPSHOT_RESOLUTION']);
  const cameraResolution = parseVisualResolution(
    cameraEnvironment ?? visualInput['cameraResolution'],
    cameraEnvironment === undefined
      ? `"visualInput.cameraResolution" in ${configPath}`
      : 'QWEN_LIVE_CAMERA_RESOLUTION',
    false,
    { width: DEFAULT_LIVE_WIDTH, height: DEFAULT_LIVE_HEIGHT },
    MAX_LIVE_WIDTH,
    MAX_LIVE_HEIGHT,
  );
  if (cameraResolution === 'native') {
    throw new Error('Camera resolution cannot be native.');
  }
  const cameraSnapshotResolution = parseVisualResolution(
    cameraSnapshotEnvironment ?? visualInput['cameraSnapshotResolution'],
    cameraSnapshotEnvironment === undefined
      ? `"visualInput.cameraSnapshotResolution" in ${configPath}`
      : 'QWEN_LIVE_CAMERA_SNAPSHOT_RESOLUTION',
    true,
    'native',
    MAX_SNAPSHOT_WIDTH,
    MAX_SNAPSHOT_HEIGHT,
  );
  const liveResolution = parseVisualResolution(
    liveEnvironment ?? visualInput['liveResolution'],
    liveEnvironment === undefined
      ? `"visualInput.liveResolution" in ${configPath}`
      : 'QWEN_LIVE_VISUAL_LIVE_RESOLUTION',
    false,
    { width: DEFAULT_LIVE_WIDTH, height: DEFAULT_LIVE_HEIGHT },
    MAX_LIVE_WIDTH,
    MAX_LIVE_HEIGHT,
  );
  if (liveResolution === 'native') {
    throw new Error('Live Feed resolution cannot be native.');
  }
  const snapshotResolution = parseVisualResolution(
    snapshotEnvironment ?? visualInput['snapshotResolution'],
    snapshotEnvironment === undefined
      ? `"visualInput.snapshotResolution" in ${configPath}`
      : 'QWEN_LIVE_VISUAL_SNAPSHOT_RESOLUTION',
    true,
    'native',
    MAX_SNAPSHOT_WIDTH,
    MAX_SNAPSHOT_HEIGHT,
  );
  return {
    source,
    mode,
    screenDisplayId: screenDisplayId.toLowerCase(),
    fps: resolveVisualFps(env, visualInput, configPath),
    cameraResolution,
    cameraSnapshotResolution,
    liveResolution,
    snapshotResolution,
  };
}

// 【補足】proactive 設定の各階層で許可されるキー一覧。strictObject() に渡して未知キーを検出する。
// `as const` を付けると配列が readonly のリテラル型タプルになる（値の書き換え不可）。
const PROACTIVE_KEYS = [
  'enabled',
  'monitor',
  'scheduler',
  'vision',
  'audio',
] as const;
const PROACTIVE_MONITOR_KEYS = ['sessionRecycleEvals'] as const;
const PROACTIVE_SCHEDULER_KEYS = [
  'evalIntervalSec',
  'maxConcurrentTasks',
  'maxFailuresPerTask',
  'repeat',
] as const;
const PROACTIVE_REPEAT_KEYS = [
  'cooldownSec',
  'maxWaitTtsSec',
  'clearBufferOnResume',
] as const;
const PROACTIVE_VISION_KEYS = [
  'fps',
  'windowSizeSec',
  'minEvalDurationSec',
] as const;
const PROACTIVE_AUDIO_KEYS = ['windowSizeSec', 'minEvalDurationSec'] as const;

// 【補足】raw が「許可されたキーだけを持つオブジェクト」であることを検証して返す。
// undefined なら {}（未設定扱い）。オブジェクト以外や未知のキーがあればパス付きでエラーにする。
function strictObject(
  raw: unknown,
  path: string,
  configPath: string,
  allowedKeys: readonly string[],
): Record<string, unknown> {
  if (raw === undefined) return {};
  if (!isRecordLike(raw)) {
    throw new Error(`Invalid "${path}" in ${configPath}: expected an object`);
  }
  const unknownKeys = Object.keys(raw).filter(
    (key) => !allowedKeys.includes(key),
  );
  if (unknownKeys.length > 0) {
    throw new Error(
      `Invalid "${path}" in ${configPath}: unknown key(s): ${unknownKeys
        .map((key) => JSON.stringify(key))
        .join(', ')}`,
    );
  }
  return raw;
}

// 【補足】数値設定の検証。undefined なら fallback、それ以外は number 型で有限かつ
// [minimum, maximum] の範囲内（integer=true なら整数）でなければエラー。
// 環境変数と違い、文字列 "2" は受け付けない（JSON の数値型のみ）。
function proactiveNumber(
  raw: unknown,
  fallback: number,
  path: string,
  configPath: string,
  minimum: number,
  maximum: number,
  integer = false,
): number {
  if (raw === undefined) return fallback;
  if (
    typeof raw !== 'number' ||
    !Number.isFinite(raw) ||
    (integer && !Number.isInteger(raw)) ||
    raw < minimum ||
    raw > maximum
  ) {
    throw new Error(
      `Invalid "${path}" in ${configPath}: ${JSON.stringify(raw)} ` +
        `(expected ${integer ? 'an integer' : 'a finite number'} from ${minimum} to ${maximum})`,
    );
  }
  return raw;
}

// 【補足】真偽値設定の検証。undefined なら fallback、boolean 以外はエラー。
function proactiveBoolean(
  raw: unknown,
  fallback: boolean,
  path: string,
  configPath: string,
): boolean {
  if (raw === undefined) return fallback;
  if (typeof raw !== 'boolean') {
    throw new Error(
      `Invalid "${path}" in ${configPath}: ${JSON.stringify(raw)} (expected a boolean)`,
    );
  }
  return raw;
}

// 【補足】proactive.enabled の解決。環境変数 QWEN_LIVE_PROACTIVE_ENABLED（true/false/1/0）が
// あればそれを優先し、なければ config.json の proactive.enabled、さらになければ既定値 true。
function resolveProactiveEnabled(
  env: Record<string, string | undefined>,
  proactive: Record<string, unknown>,
  configPath: string,
): boolean {
  const environment = env['QWEN_LIVE_PROACTIVE_ENABLED'];
  if (environment !== undefined) {
    switch (environment.trim()) {
      case 'true':
      case '1':
        return true;
      case 'false':
      case '0':
        return false;
      default:
        throw new Error(
          `Invalid QWEN_LIVE_PROACTIVE_ENABLED: ${JSON.stringify(environment)} ` +
            '(expected true, false, 1, or 0)',
        );
    }
  }
  return proactiveBoolean(
    proactive['enabled'],
    DEFAULT_PROACTIVE_CONFIG.enabled,
    'proactive.enabled',
    configPath,
  );
}

// 【補足】proactive 設定全体を組み立てる。手順:
// 1. 各階層（proactive / monitor / scheduler / repeat / vision / audio）を strictObject で取り出す
// 2. 窓幅（windowSizeSec）と最小評価時間（minEvalDurationSec）の整合性（最小 ≦ 窓幅）を検証
// 3. 各数値を範囲チェックしつつ既定値で埋めた ProactiveConfig を返す
// enabled 以外は環境変数で上書きできず、config.json のみで設定する。
function resolveProactive(
  env: Record<string, string | undefined>,
  file: Record<string, unknown>,
  configPath: string,
): ProactiveConfig {
  const proactive = strictObject(
    file['proactive'],
    'proactive',
    configPath,
    PROACTIVE_KEYS,
  );
  const monitor = strictObject(
    proactive['monitor'],
    'proactive.monitor',
    configPath,
    PROACTIVE_MONITOR_KEYS,
  );
  const scheduler = strictObject(
    proactive['scheduler'],
    'proactive.scheduler',
    configPath,
    PROACTIVE_SCHEDULER_KEYS,
  );
  const repeat = strictObject(
    scheduler['repeat'],
    'proactive.scheduler.repeat',
    configPath,
    PROACTIVE_REPEAT_KEYS,
  );
  const vision = strictObject(
    proactive['vision'],
    'proactive.vision',
    configPath,
    PROACTIVE_VISION_KEYS,
  );
  const audio = strictObject(
    proactive['audio'],
    'proactive.audio',
    configPath,
    PROACTIVE_AUDIO_KEYS,
  );

  const visionWindowSizeSec = proactiveNumber(
    vision['windowSizeSec'],
    DEFAULT_PROACTIVE_CONFIG.vision.windowSizeSec,
    'proactive.vision.windowSizeSec',
    configPath,
    0.1,
    86_400,
  );
  const visionMinEvalDurationSec = proactiveNumber(
    vision['minEvalDurationSec'],
    DEFAULT_PROACTIVE_CONFIG.vision.minEvalDurationSec,
    'proactive.vision.minEvalDurationSec',
    configPath,
    0,
    86_400,
  );
  if (visionMinEvalDurationSec > visionWindowSizeSec) {
    throw new Error(
      `Invalid "proactive.vision.minEvalDurationSec" in ${configPath}: ` +
        'must not exceed proactive.vision.windowSizeSec',
    );
  }

  const audioWindowSizeSec = proactiveNumber(
    audio['windowSizeSec'],
    DEFAULT_PROACTIVE_CONFIG.audio.windowSizeSec,
    'proactive.audio.windowSizeSec',
    configPath,
    0.1,
    86_400,
  );
  const audioMinEvalDurationSec = proactiveNumber(
    audio['minEvalDurationSec'],
    DEFAULT_PROACTIVE_CONFIG.audio.minEvalDurationSec,
    'proactive.audio.minEvalDurationSec',
    configPath,
    0,
    86_400,
  );
  if (audioMinEvalDurationSec > audioWindowSizeSec) {
    throw new Error(
      `Invalid "proactive.audio.minEvalDurationSec" in ${configPath}: ` +
        'must not exceed proactive.audio.windowSizeSec',
    );
  }

  return {
    enabled: resolveProactiveEnabled(env, proactive, configPath),
    monitor: {
      sessionRecycleEvals: proactiveNumber(
        monitor['sessionRecycleEvals'],
        DEFAULT_PROACTIVE_CONFIG.monitor.sessionRecycleEvals,
        'proactive.monitor.sessionRecycleEvals',
        configPath,
        1,
        1_000_000,
        true,
      ),
    },
    scheduler: {
      evalIntervalSec: proactiveNumber(
        scheduler['evalIntervalSec'],
        DEFAULT_PROACTIVE_CONFIG.scheduler.evalIntervalSec,
        'proactive.scheduler.evalIntervalSec',
        configPath,
        0.05,
        3_600,
      ),
      // 【補足】旧項目 maxConcurrentTasks は、指定された場合のみ検証して結果に含める（後方互換）。
      ...(scheduler['maxConcurrentTasks'] !== undefined
        ? {
            maxConcurrentTasks: proactiveNumber(
              scheduler['maxConcurrentTasks'],
              4,
              'proactive.scheduler.maxConcurrentTasks',
              configPath,
              1,
              1_024,
              true,
            ),
          }
        : {}),
      maxFailuresPerTask: proactiveNumber(
        scheduler['maxFailuresPerTask'],
        DEFAULT_PROACTIVE_CONFIG.scheduler.maxFailuresPerTask,
        'proactive.scheduler.maxFailuresPerTask',
        configPath,
        1,
        1_000_000,
        true,
      ),
      repeat: {
        cooldownSec: proactiveNumber(
          repeat['cooldownSec'],
          DEFAULT_PROACTIVE_CONFIG.scheduler.repeat.cooldownSec,
          'proactive.scheduler.repeat.cooldownSec',
          configPath,
          0,
          86_400,
        ),
        maxWaitTtsSec: proactiveNumber(
          repeat['maxWaitTtsSec'],
          DEFAULT_PROACTIVE_CONFIG.scheduler.repeat.maxWaitTtsSec,
          'proactive.scheduler.repeat.maxWaitTtsSec',
          configPath,
          0.1,
          86_400,
        ),
        clearBufferOnResume: proactiveBoolean(
          repeat['clearBufferOnResume'],
          DEFAULT_PROACTIVE_CONFIG.scheduler.repeat.clearBufferOnResume,
          'proactive.scheduler.repeat.clearBufferOnResume',
          configPath,
        ),
      },
    },
    vision: {
      fps: proactiveNumber(
        vision['fps'],
        DEFAULT_PROACTIVE_CONFIG.vision.fps,
        'proactive.vision.fps',
        configPath,
        0.1,
        60,
      ),
      windowSizeSec: visionWindowSizeSec,
      minEvalDurationSec: visionMinEvalDurationSec,
    },
    audio: {
      windowSizeSec: audioWindowSizeSec,
      minEvalDurationSec: audioMinEvalDurationSec,
    },
  };
}

/**
 * Validate one raw backend entry (already known to be an object) from the
 * named source. Kind-mismatched keys fail loud: a silently ignored
 * `command` on a qwen-code entry is a config mistake, not a default.
 *
 * 日本語
 * 指定された出どころ（環境変数 QWEN_LIVE_BACKENDS または config.json）にある生のバックエンド
 * エントリ 1 件（オブジェクトであることは確認済み）を検証する。kind に合わないキーは明示的に
 * エラーにする。qwen-code エントリに書かれた `command` を黙って無視するのは既定動作ではなく設定ミスだから。
 * 【補足】qwen-code では serveUrl（または旧名 baseUrl）と token、acp では command/args/env/cwd を受け付ける。
 * "default": true のエントリが既定バックエンドになる。
 */
function parseBackend(
  raw: Record<string, unknown>,
  source: string,
  index: number,
): BackendConfig {
  const where = `${source} entry #${index + 1}`;
  const name = str(raw['name']);
  if (!name || !BACKEND_NAME_PATTERN.test(name)) {
    throw new Error(
      `Invalid backend name in ${where}: ${JSON.stringify(raw['name'])} ` +
        '(expected up to 32 chars of letters, digits, "_" or "-", no ":")',
    );
  }
  const kind = raw['kind'];
  if (kind === 'qwen-code') {
    for (const banned of ['command', 'args', 'env', 'cwd']) {
      if (raw[banned] !== undefined) {
        throw new Error(
          `"${banned}" is not valid for kind qwen-code (${where})`,
        );
      }
    }
    const baseUrl = str(raw['serveUrl'] ?? raw['baseUrl']) ?? DEFAULT_SERVE_URL;
    const token = str(raw['token']);
    return {
      name,
      kind,
      baseUrl,
      ...(token ? { token } : {}),
      isDefault: raw['default'] === true,
    };
  }
  if (kind === 'acp') {
    for (const banned of ['serveUrl', 'baseUrl', 'token']) {
      if (raw[banned] !== undefined) {
        throw new Error(`"${banned}" is not valid for kind acp (${where})`);
      }
    }
    const command = str(raw['command']);
    if (!command) {
      throw new Error(`Invalid acp backend "command" in ${where}`);
    }
    const rawArgs = raw['args'] ?? [];
    if (
      !Array.isArray(rawArgs) ||
      rawArgs.some((arg) => typeof arg !== 'string')
    ) {
      throw new Error(
        `Invalid acp backend "args" in ${where}: expected string[]`,
      );
    }
    const rawEnv = raw['env'] ?? {};
    if (!isRecordLike(rawEnv)) {
      throw new Error(
        `Invalid acp backend "env" in ${where}: expected an object`,
      );
    }
    for (const [key, value] of Object.entries(rawEnv)) {
      if (typeof value !== 'string') {
        throw new Error(
          `Invalid acp backend "env" value for "${key}" in ${where}: expected a string`,
        );
      }
    }
    const cwd = pathStr(raw['cwd']);
    return {
      name,
      kind,
      command,
      args: rawArgs as string[],
      env: rawEnv as Record<string, string>,
      ...(cwd ? { cwd } : {}),
      isDefault: raw['default'] === true,
    };
  }
  throw new Error(
    `Invalid backend "kind" in ${where}: ${JSON.stringify(kind)} ` +
      '(expected "qwen-code" or "acp")',
  );
}

// 【補足】`value is Record<...>` は型ガード（type guard）。true を返した分岐では、
// TypeScript が value をその型として扱う（Java の instanceof 後のキャストを自動で行うイメージ）。
// 配列も typeof が 'object' になるため明示的に除外している。
function isRecordLike(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// 【補足】バックエンド一覧を決める。優先順:
// 1. 環境変数 QWEN_LIVE_BACKENDS（JSON 配列文字列）
// 2. config.json の "backends" 配列
// 3. どちらも無ければ旧形式（serveUrl/serveToken）から qwen-code バックエンド 1 件を合成
// その後、名前の重複（大文字小文字を区別しない）と既定（default）指定の数を検証する。
// 1 件だけなら暗黙的に既定、複数なら明示的にちょうど 1 件を default にする必要がある。
function parseBackends(
  env: Record<string, string | undefined>,
  file: Record<string, unknown>,
  configPath: string,
): BackendConfig[] {
  let entries: unknown;
  let source: string;
  const envBackends = str(env['QWEN_LIVE_BACKENDS']);
  if (envBackends !== undefined) {
    try {
      entries = JSON.parse(envBackends);
    } catch (error) {
      throw new Error(
        `Invalid QWEN_LIVE_BACKENDS: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    source = 'QWEN_LIVE_BACKENDS';
  } else if (file['backends'] !== undefined) {
    entries = file['backends'];
    source = configPath;
  } else {
    // Legacy single-backend spellings synthesize the implicit qwen-code
    // backend so existing configs (and the e2e harness) keep working.
    // 旧来の単一バックエンド形式の設定から、暗黙の qwen-code バックエンドを合成する。
    // これにより既存の設定ファイル（および E2E テストハーネス）がそのまま動き続ける。
    const baseUrl =
      str(env['QWEN_LIVE_SERVE_URL']) ??
      str(file['serveUrl']) ??
      DEFAULT_SERVE_URL;
    const token = str(env['QWEN_SERVER_TOKEN']) ?? str(file['serveToken']);
    return [
      {
        name: 'qwen-code',
        kind: 'qwen-code',
        baseUrl,
        ...(token ? { token } : {}),
        isDefault: true,
      },
    ];
  }
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new Error(
      `${source}: "backends" must be a non-empty array, got ${JSON.stringify(entries)}`,
    );
  }
  const backends = entries.map((entry, index) => {
    if (!isRecordLike(entry)) {
      throw new Error(`${source} entry #${index + 1} must be an object`);
    }
    return parseBackend(entry, source, index);
  });
  const names = new Set<string>();
  for (const backend of backends) {
    const lower = backend.name.toLowerCase();
    if (names.has(lower)) {
      throw new Error(`duplicate backend name '${backend.name}' in ${source}`);
    }
    names.add(lower);
  }
  const defaults = backends.filter((backend) => backend.isDefault);
  if (defaults.length > 1) {
    throw new Error(`${source}: at most one backend may set "default": true`);
  }
  if (defaults.length === 0 && backends.length > 1) {
    throw new Error(
      `${source}: mark one backend "default": true (a single entry is implicitly the default)`,
    );
  }
  if (defaults.length === 0 && backends.length === 1) {
    backends[0] = { ...backends[0], isDefault: true };
  }
  return backends;
}

// 【補足】設定読み込みのエントリポイント。呼び出し元は packages/qwen-live/src/index.ts の main()。
// env 引数の既定値が process.env なので、テストでは任意の環境変数オブジェクトを渡して差し替えられる。
// 処理の流れ:
// 1. dataDir（QWEN_LIVE_DATA_DIR または ~/.qwen-live）を決め、その下の config.json を読む
// 2. Realtime API キー（DASHSCOPE_API_KEY → QWEN_LIVE_REALTIME_API_KEY → realtimeApiKey）は必須
// 3. ポート・視覚入力・プロアクティブ・メモリ・バックエンドを各関数で解決・検証
// 4. 音声（voice、既定 'Tina'）・既定 cwd・ショートカット・ディスカバリーディレクトリ等をまとめて返す
// 値が無い任意項目は `...(x ? { x } : {})` でプロパティ自体を省略する（undefined を入れない）。
export function loadConfig(
  env: Record<string, string | undefined> = process.env,
): LiveConfig {
  const dataDir =
    pathStr(env['QWEN_LIVE_DATA_DIR']) ?? join(homedir(), '.qwen-live');
  const configPath = join(dataDir, 'config.json');
  const file = readConfigFile(configPath);
  const language = resolveLiveLanguage(file['language']);

  const apiKey =
    str(env['DASHSCOPE_API_KEY']) ??
    str(env['QWEN_LIVE_REALTIME_API_KEY']) ??
    str(file['realtimeApiKey']);
  if (!apiKey) {
    throw new Error(
      'A DashScope realtime API key is required: set DASHSCOPE_API_KEY ' +
        `or put "realtimeApiKey" in ${configPath}.`,
    );
  }

  const port = resolvePort(env, file, configPath);
  const visualInput = resolveVisualInput(env, file, configPath);
  const proactive = resolveProactive(env, file, configPath);
  const memory = resolveMemoryConfig(file['memory'], dataDir, configPath);
  const backends = parseBackends(env, file, configPath);

  const voice = str(env['QWEN_LIVE_VOICE']) ?? str(file['voice']) ?? 'Tina';
  const defaultCwd =
    pathStr(env['QWEN_LIVE_CWD']) ?? pathStr(file['defaultCwd']);
  const shortcut = str(env['QWEN_LIVE_SHORTCUT']) ?? str(file['shortcut']);

  return {
    language,
    realtime: {
      endpoint:
        str(env['QWEN_LIVE_REALTIME_ENDPOINT']) ??
        str(file['realtimeEndpoint']) ??
        DEFAULT_REALTIME_ENDPOINT,
      apiKey,
      model:
        str(env['QWEN_LIVE_REALTIME_MODEL']) ??
        str(file['realtimeModel']) ??
        DEFAULT_REALTIME_MODEL,
      ...(voice ? { voice } : {}),
    },
    backends,
    ...(defaultCwd ? { defaultCwd } : {}),
    dataDir,
    discoveryDir:
      pathStr(env['QWEN_LIVE_DISCOVERY_DIR']) ??
      pathStr(file['discoveryDir']) ??
      getStableLiveDiscoveryBaseDir(),
    ...(shortcut ? { shortcut } : {}),
    visualInput,
    proactive,
    memory,
    port,
  };
}
