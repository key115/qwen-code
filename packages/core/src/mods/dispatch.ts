/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Mod（拡張機能）のイベントディスパッチで使う定義と検証処理。
// - MOD_METHODS / MOD_EVENTS: Mod が呼べる `$` API メソッドと、フックで受け取れるイベントの一覧
// - promptSubmitCall / modelCompleteCall: Mod からの API 呼び出し引数をイベント入力に変換する
// - validateInput: フックが next(e) で下流へ渡す入力を検証する（固定（pinned）フィールドの改変禁止など）
// - validateResult: フックやホストが返す結果の形を検証する
// - ModBudget: フックの実行時間予算（タイムアウト）を管理する
// Mod は信頼できない外部コードなので、境界を越える値はすべて形・サイズ・深さを厳密に検査する。
// 主な利用元: packages/core/src/mods/mod-worker.ts（validateInput / validateResult / ModBudget）、
// runtime.ts、tool-execution.ts、tool-dialect.ts、packages/cli/src/serve/acp-http/index.ts。
import { isDeepStrictEqual } from 'node:util';
import {
  MOD_TIMEOUT_MS,
  MOD_MAX_BYTES,
  MOD_MAX_DEPTH,
  MOD_MODEL_EFFORTS,
  type ModSettingsSource,
} from './types.js';
import {
  validateToolInput,
  validToolResult,
  validToolCheck,
} from './tool-events.js';
import {
  INVALIDATABLE_EVENTS,
  MOD_RENDER_PINNED_PROPS,
  MOD_ROW_SITES,
  invalidRenderText,
  validateRenderTree,
  type ModRenderSite,
} from './render-tree.js';

// 【補足】Mod のコードから `$.xxx.yyy()` として呼べる API メソッドの一覧。
// 呼び出しはイベントとして他の Mod のフックを通過してからホストに届く。
export const MOD_METHODS = [
  'clock.now',
  'clock.sleep',
  'command.register',
  'env.get',
  'model.complete',
  'prompt.submit',
  'session.cwd',
  'session.id',
  'session.model',
  'session.root',
  'session.surface',
  'session.surfaces',
  'session.turns',
  'session.usage',
  'session.version',
  'settings.read',
  'store.delete',
  'store.get',
  'store.keys',
  'store.set',
  'telemetry.log',
  'telemetry.mark',
  'turn.abort',
  'ui.invalidate',
  'ui.log',
] as const;
// 【補足】Mod のフック（on(event, ...)）で受け取れるイベントの一覧。MOD_METHODS に加え、
// エンジン側で発生するイベント（session.start、turn.start、tool.call、ui.render など）を含む。
export const MOD_EVENTS = [
  'clock.now',
  'clock.sleep',
  'command.register',
  'command.run',
  'env.get',
  'model.complete',
  'prompt.submit',
  'session.cwd',
  'session.end',
  'session.id',
  'session.model',
  'session.root',
  'session.start',
  'session.surface',
  'session.surfaces',
  'session.turns',
  'session.usage',
  'session.version',
  'settings.read',
  'store.delete',
  'store.get',
  'store.keys',
  'store.set',
  'telemetry.log',
  'telemetry.mark',
  'tool.call',
  'tool.check',
  'turn.abort',
  'turn.complete',
  'turn.start',
  'ui.invalidate',
  'ui.log',
  'ui.render',
] as const;
// Events only some hosts raise: the load request names the sites a host
// draws, whether it raises `prompt.submit` and the tool events, whether it
// keeps a store, and whether it answers reads of its environment and settings.
//
// 日本語
// 一部のホストだけが発生させるイベント。読み込み要求では、ホストが描画するサイト、
// `prompt.submit` とツールイベントを発生させるか、ストア（永続領域）を持つか、
// 環境変数や設定の読み取りに応答するかを申告する。
export const MOD_TOOL_EVENTS: readonly ModEvent[] = ['tool.call', 'tool.check'];
export const MOD_STORE_EVENTS: readonly ModEvent[] = [
  'store.delete',
  'store.get',
  'store.keys',
  'store.set',
];
export const MOD_HOST_READ_EVENTS: readonly ModEvent[] = [
  'env.get',
  'settings.read',
];
export const MOD_HOST_EVENTS: readonly ModEvent[] = [
  'prompt.submit',
  'ui.render',
  ...MOD_TOOL_EVENTS,
  ...MOD_STORE_EVENTS,
  ...MOD_HOST_READ_EVENTS,
];
// `$` methods that read rather than dispatch, so no hook hears them.
// （日本語: ディスパッチせずに読み取るだけの `$` メソッド。そのためどのフックもこれを受け取らない。）
export const MOD_READS = ['ui.resolve'] as const;
export type ModEvent = (typeof MOD_EVENTS)[number];
export type ModMethod = (typeof MOD_METHODS)[number];
// 【補足】`name is ModMethod` は型ガード。true なら name を ModMethod 型として扱える。
export const isModMethod = (name: string): name is ModMethod =>
  (MOD_METHODS as readonly string[]).includes(name);
export type ModInput = Record<string, unknown>;
// 【補足】フック呼び出しの連鎖上の位置（どのプラグインの何番目の登録か）。
export interface ModFrame {
  plugin: number;
  registration: number;
}
// 【補足】イベントの発生元。engineOrigin はエンジン（Qwen Code 本体）自身が発生させたことを表す。
export interface ModOrigin {
  plugin: string;
  tier: 'user' | 'core';
}
export const engineOrigin: ModOrigin = { plugin: 'engine', tier: 'core' };
// 【補足】以下は検証用の小さなヘルパー群:
// - record: 配列でない（null でない）オブジェクトか
// - only: オブジェクトのキーが許可リストのものだけか（未知のキーを拒否）
// - text: 文字列か
// - commandName: スラッシュコマンド名として有効か（英数字・_・-、1〜64 文字）
// - amount: 0 以上の有限の数値か / count: 0 以上の安全な整数か
export const record = (value: unknown): value is ModInput =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const only = (value: ModInput, keys: readonly string[]) =>
  Object.keys(value).every((key) => keys.includes(key));
const text = (value: unknown) => typeof value === 'string';
const commandName = (value: unknown) =>
  typeof value === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(value);
const COMMAND_FLAGS = [
  'immediate',
  'isHidden',
  'isTerminalOnly',
  'isWorkspaceFree',
] as const;
const amount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0;
const count = (value: unknown): value is number =>
  Number.isSafeInteger(value) && Number(value) >= 0;
const SURFACES: readonly unknown[] = [
  'terminal',
  'desktop',
  'mobile',
  'vscode',
];

// Counts nesting without walking a value, so one too deep for V8 or QuickJS
// to traverse is refused before anything traverses it.
//
// 日本語
// 値を辿らずにネストの深さを数える。V8 や QuickJS が辿れないほど深い値を、何かが辿る前に
// 拒否するため。
// 【補足】JSON 文字列を 1 文字ずつ走査し、文字列リテラル内（"..." の中、\ エスケープを考慮）を
// 除いて `{` `[` で +1、`}` `]` で -1 し、最大の深さを返す。JSON.parse は再帰的に処理するので、
// 深すぎる JSON をそのまま parse するとスタックオーバーフローを起こしうる。
export function jsonDepth(json: string): number {
  let depth = 0;
  let deepest = 0;
  let quoted = false;
  for (let i = 0; i < json.length; i++) {
    const code = json.charCodeAt(i);
    if (quoted) {
      if (code === 0x5c) i++;
      else if (code === 0x22) quoted = false;
    } else if (code === 0x22) quoted = true;
    else if (code === 0x7b || code === 0x5b)
      deepest = Math.max(deepest, ++depth);
    else if (code === 0x7d || code === 0x5d) depth--;
  }
  return deepest;
}

// 【補足】JSON の深さが MOD_MAX_DEPTH を超えていたら例外を投げる。
export function assertModDepth(json: string, label: string): void {
  if (jsonDepth(json) > MOD_MAX_DEPTH)
    throw new Error(`${label} nests deeper than ${MOD_MAX_DEPTH} levels.`);
}

/**
 * The event input a `$.prompt.submit({ text, asUser? })` call raises: the
 * caller's own name as its origin, and no wait, since it runs once idle.
 *
 * 日本語
 * `$.prompt.submit({ text, asUser? })` の呼び出しが発生させるイベント入力。発生元（origin）には
 * 呼び出した Mod 自身の名前を入れ、待機（wait）はしない。アイドル状態になってから一度だけ
 * 実行されるため。
 * 【補足】attachments は受け付けない。asUser は指定するなら true のみ。
 * `...(cond && { asUser: true })` は、条件が false のとき `...false` となり何も展開されない
 * （条件付きでプロパティを追加するイディオム）。
 */
export function promptSubmitCall(value: unknown, plugin: string): ModInput {
  if (
    !record(value) ||
    !only(value, ['text', 'asUser']) ||
    !text(value['text']) ||
    (value['asUser'] !== undefined && value['asUser'] !== true)
  )
    throw new Error(
      record(value) && 'attachments' in value
        ? 'Mod prompt.submit does not take attachments.'
        : 'Mod prompt.submit takes { text, asUser? } with asUser true when given.',
    );
  return {
    text: value['text'],
    wait: false,
    origin: {
      kind: 'plugin',
      name: plugin,
      ...(value['asUser'] === true && { asUser: true }),
    },
  };
}

// Claude Code's ceilings: a reply's tokens (the model's own limit may be
// lower, which the host judges) and a timer's longest wait.
//
// 日本語
// Claude Code の上限値: 応答のトークン数（モデル自身の上限はもっと低い場合があり、それはホストが
// 判断する）と、タイマーの最長待ち時間。
// 【補足】2_147_483_647 は 32 ビット符号付き整数の最大値で、setTimeout が扱える最大の遅延（約 24.8 日）。
export const MOD_MODEL_MAX_TOKENS = 64_000;
const MAX_TIMER_MS = 2_147_483_647;
const MODEL_REQUEST_KEYS = [
  'model',
  'prompt',
  'system',
  'maxTokens',
  'effort',
  'timeoutMs',
] as const;

// A string, or blocks of `{ text, cache? }` with `cache` true when given.
// （日本語: 文字列、または `{ text, cache? }` のブロックの配列。`cache` は指定するなら true。
// 【補足】この関数はブロック配列（最大 1000 個）かどうかだけを判定する。cache はプロンプトキャッシュの指定と思われる【推測】。）
function textBlocks(value: unknown): value is Array<Record<string, unknown>> {
  return (
    Array.isArray(value) &&
    value.length <= 1000 &&
    value.every(
      (block) =>
        record(block) &&
        only(block, ['text', 'cache']) &&
        text(block['text']) &&
        (block['cache'] === undefined || block['cache'] === true),
    )
  );
}

// 【補足】prompt / system を「連結したテキスト」と「元のブロック配列（あれば）」の組に正規化する。
function modelText(
  value: unknown,
  key: string,
): { text: string; blocks?: Array<{ text: string; cache?: true }> } {
  if (text(value)) return { text: value };
  if (!textBlocks(value))
    throw new Error(
      `Mod model.complete takes ${key} as a string or a list of { text, cache? } blocks.`,
    );
  const blocks = value.map((block) => ({
    text: block['text'] as string,
    ...(block['cache'] === true && { cache: true as const }),
  }));
  return { text: blocks.map((block) => block.text).join(''), blocks };
}

// 【補足】model.complete の数値パラメータを検証する: maxTokens（1〜MOD_MODEL_MAX_TOKENS の整数）、
// effort（MOD_MODEL_EFFORTS のいずれか）、timeoutMs（1〜MAX_TIMER_MS の整数）。
function modelLimits(value: ModInput): void {
  const maxTokens = value['maxTokens'];
  if (
    maxTokens !== undefined &&
    !(Number.isSafeInteger(maxTokens) && Number(maxTokens) > 0)
  )
    throw new Error(
      'Mod model.complete takes maxTokens as a positive whole number.',
    );
  if (Number(maxTokens) > MOD_MODEL_MAX_TOKENS)
    throw new Error(
      `Mod model.complete maxTokens ${maxTokens} is over the limit of ${MOD_MODEL_MAX_TOKENS}.`,
    );
  if (
    value['effort'] !== undefined &&
    !(MOD_MODEL_EFFORTS as readonly unknown[]).includes(value['effort'])
  )
    throw new Error(
      `Mod model.complete takes effort as one of ${MOD_MODEL_EFFORTS.join(', ')}.`,
    );
  const timeoutMs = value['timeoutMs'];
  if (
    timeoutMs !== undefined &&
    !(
      Number.isSafeInteger(timeoutMs) &&
      Number(timeoutMs) > 0 &&
      Number(timeoutMs) <= MAX_TIMER_MS
    )
  )
    throw new Error(
      `Mod model.complete takes timeoutMs as a whole number from 1 to ${MAX_TIMER_MS}.`,
    );
}

/**
 * The event input a `$.model.complete(request)` call raises, in Claude Code's
 * `ModelCompleteInput`: the caller's blocks joined into `prompt` and `system`
 * and kept beside them as given.
 *
 * 日本語
 * `$.model.complete(request)` の呼び出しが発生させるイベント入力。Claude Code の
 * `ModelCompleteInput` の形に合わせる。呼び出し元が渡したブロックは連結して `prompt` と `system` にし、
 * 元のブロックも渡されたままの形でその横（promptBlocks / systemBlocks）に保持する。
 */
export function modelCompleteCall(value: unknown): ModInput {
  if (!record(value) || !only(value, MODEL_REQUEST_KEYS))
    throw new Error(
      'Mod model.complete takes { model, prompt, system?, maxTokens?, effort?, timeoutMs? }.',
    );
  if (!text(value['model']) || !value['model'].trim())
    throw new Error('Mod model.complete needs a model.');
  modelLimits(value);
  const prompt = modelText(value['prompt'], 'prompt');
  const system =
    value['system'] === undefined
      ? undefined
      : modelText(value['system'], 'system');
  return {
    model: value['model'],
    prompt: prompt.text,
    ...(system && { system: system.text }),
    ...(prompt.blocks && { promptBlocks: prompt.blocks }),
    ...(system?.blocks && { systemBlocks: system.blocks }),
    ...(value['maxTokens'] !== undefined && { maxTokens: value['maxTokens'] }),
    ...(value['effort'] !== undefined && { effort: value['effort'] }),
    ...(value['timeoutMs'] !== undefined && { timeoutMs: value['timeoutMs'] }),
  };
}

// What a hook passes down: the request as text, its blocks beside it.
// （日本語: フックが下流へ渡すもの。リクエストはテキストとして、ブロックはその横に添えて渡す。
// 【補足】system は null / false も「無し」として許容する。）
function validateModelInput(value: ModInput): void {
  if (
    !only(value, [
      'model',
      'prompt',
      'system',
      'promptBlocks',
      'systemBlocks',
      'maxTokens',
      'effort',
      'timeoutMs',
    ]) ||
    !text(value['model']) ||
    !value['model'].trim() ||
    !text(value['prompt']) ||
    !(
      value['system'] === undefined ||
      value['system'] === null ||
      value['system'] === false ||
      text(value['system'])
    ) ||
    (value['promptBlocks'] !== undefined &&
      !textBlocks(value['promptBlocks'])) ||
    (value['systemBlocks'] !== undefined && !textBlocks(value['systemBlocks']))
  )
    throw new Error(
      'Mod model.complete takes { model, prompt, system?, promptBlocks?, systemBlocks?, maxTokens?, effort?, timeoutMs? } with prompt and system as text.',
    );
  modelLimits(value);
}

// Claude Code's `ModelCompleteResult`, answered by a hook or by the host.
// （日本語: Claude Code の `ModelCompleteResult`。フックまたはホストが返す。
// 【補足】有効な形は 3 通り: 応答あり { isAnswered: true, text, usage }、API エラー
// { isAnswered: false, reason: 'api-error', status（100〜599 または null）, error, usage }、
// その他 { isAnswered: false, reason: 'empty-reply' | 'aborted', usage }。usage は 4 種のトークン数が必須。）
export function validModelResult(value: unknown): boolean {
  if (
    !record(value) ||
    !record(value['usage']) ||
    !only(value['usage'], TURN_TOKENS) ||
    !TURN_TOKENS.every((key) => count((value['usage'] as ModInput)[key]))
  )
    return false;
  if (value['isAnswered'] === true)
    return only(value, ['isAnswered', 'text', 'usage']) && text(value['text']);
  if (value['isAnswered'] !== false) return false;
  if (value['reason'] === 'api-error')
    return (
      only(value, ['isAnswered', 'reason', 'status', 'error', 'usage']) &&
      (value['status'] === null ||
        (Number.isInteger(value['status']) &&
          Number(value['status']) >= 100 &&
          Number(value['status']) <= 599)) &&
      text(value['error'])
    );
  return (
    only(value, ['isAnswered', 'reason', 'usage']) &&
    (value['reason'] === 'empty-reply' || value['reason'] === 'aborted')
  );
}

// 【補足】フックが next(e) で下流に渡す入力 value を、元の入力 original と比較して検証する。
// イベントごとに「変更してよいフィールド」と「固定（pinned）で変更不可のフィールド」が決まっている。
// 例: command.run は args だけ変更可、prompt.submit は text と context だけ変更可（origin/wait/turnId は固定）、
// それ以外の未知イベントは一切変更不可（isDeepStrictEqual で完全一致を要求）。
// 最後に、JSON 化したサイズが MOD_MAX_BYTES を超えていないかも確認する。
// `asserts value is ModInput` はアサーション関数の型注釈で、例外を投げずに戻れば以降 value は
// ModInput 型として扱われる。
// 【補足】original が空オブジェクト（`Object.keys(original).length === 0`）の場合は、Mod 自身の API 呼び出し
// 引数の検証（mod-worker.ts で `validateInput(method, input, {})` として呼ばれる）とみなし、
// 固定フィールドの比較を省略する分岐がある（env.get / settings.read / telemetry.log / store 系）。
export function validateInput(
  event: ModEvent,
  value: unknown,
  original: ModInput,
): asserts value is ModInput {
  if (!record(value)) throw new Error('Invalid Mod event input.');
  if (event === 'tool.call') {
    validateToolInput(value, original);
  } else if (event === 'command.run') {
    if (
      typeof value['args'] !== 'string' ||
      !isDeepStrictEqual({ ...value, args: '' }, { ...original, args: '' })
    )
      throw new Error('Mod hook changed pinned event fields.');
  } else if (event === 'prompt.submit') {
    if (
      !only(value, ['text', 'context', 'origin', 'wait', 'turnId']) ||
      !text(value['text']) ||
      !validContext(value['context']) ||
      ['origin', 'wait', 'turnId'].some(
        (key) => !isDeepStrictEqual(value[key], original[key]),
      )
    )
      throw new Error(
        'Mod prompt.submit takes { text, context } as a list of texts; origin, wait and turnId are pinned.',
      );
  } else if (event === 'command.register') {
    const aliases = value['aliases'];
    if (
      !only(value, [
        'name',
        'description',
        'argumentHint',
        'aliases',
        ...COMMAND_FLAGS,
      ]) ||
      !commandName(value['name']) ||
      typeof value['description'] !== 'string' ||
      !value['description'].trim() ||
      value['description'].length > 2000 ||
      (value['argumentHint'] !== undefined &&
        typeof value['argumentHint'] !== 'string') ||
      (aliases !== undefined &&
        !(
          Array.isArray(aliases) &&
          aliases.length <= 8 &&
          aliases.every(commandName)
        )) ||
      COMMAND_FLAGS.some(
        (flag) => value[flag] !== undefined && value[flag] !== true,
      )
    )
      throw new Error('Invalid Mod command specification.');
  } else if (event === 'ui.log') {
    if (
      Object.keys(value).some((key) => !['text', 'to'].includes(key)) ||
      typeof value['text'] !== 'string' ||
      value['text'].length > 10000 ||
      (value['to'] !== 'debug' && value['to'] !== 'transcript')
    )
      throw new Error('Invalid or oversized Mod log.');
  } else if (event === 'session.usage') {
    if (
      !only(value, ['breakdown', 'columns']) ||
      (value['breakdown'] !== undefined &&
        value['breakdown'] !== 'full' &&
        value['breakdown'] !== 'summary') ||
      (value['columns'] !== undefined &&
        !(
          Number.isSafeInteger(value['columns']) && Number(value['columns']) > 0
        ))
    )
      throw new Error('Invalid Mod session.usage arguments.');
  } else if (event === 'clock.sleep') {
    if (!only(value, ['ms']) || !amount(value['ms']))
      throw new Error('Mod sleep needs a non-negative number of milliseconds.');
  } else if (event === 'turn.abort') {
    if (!only(value, ['turnId']) || !text(value['turnId']))
      throw new Error(
        'Mod turn.abort takes { turnId } (the id turn.start carried).',
      );
  } else if (event === 'ui.invalidate') {
    if (
      !only(value, ['event']) ||
      !(INVALIDATABLE_EVENTS as readonly unknown[]).includes(value['event'])
    )
      throw new Error(
        'Mod ui.invalidate takes ui.render or a cached-answer event.',
      );
  } else if (event === 'env.get') {
    if (!only(value, ['name']) || !envName(value['name']))
      throw new Error('Mod env.get takes the name of a variable.');
    if (Object.keys(original).length && value['name'] !== original['name'])
      throw new Error('Mod hook changed pinned event fields.');
  } else if (event === 'settings.read') {
    if (
      !only(value, ['source', 'layers']) ||
      (value['source'] !== undefined &&
        !MOD_SETTINGS_SOURCES.includes(value['source'] as string)) ||
      !Array.isArray(value['layers'])
    )
      throw new Error(
        `Mod settings.read takes { source?, key? } with source one of ${MOD_SETTINGS_SOURCES.join(', ')}.`,
      );
    // The host's layers reach every hook as the host read them.
    // （日本語: ホストの設定レイヤーは、ホストが読んだそのままの形ですべてのフックに届く。）
    if (
      Object.keys(original).length &&
      (value['source'] !== original['source'] ||
        !isDeepStrictEqual(value['layers'], original['layers']))
    )
      throw new Error('Mod hook changed pinned event fields.');
  } else if (event === 'telemetry.log') {
    if (!validTelemetryLog(value))
      throw new Error(
        'Mod telemetry.log takes { to?: "anthropic", event, props? } or { to: "collector", event, attributes, loggedAt, span? }.',
      );
    if (Object.keys(original).length && value['to'] !== original['to'])
      throw new Error('Mod hook changed pinned event fields.');
  } else if (event === 'telemetry.mark') {
    if (!validTelemetryMark(value))
      throw new Error(
        'Mod telemetry.mark takes { feature, kind: "ok" | "sad" | "bad", reason?, props? }.',
      );
  } else if (event === 'model.complete') {
    validateModelInput(value);
  } else if (MOD_STORE_EVENTS.includes(event)) {
    validateStoreInput(event, value, original);
  } else if (event === 'ui.render') {
    validateRenderInput(value, original);
  } else if (!isDeepStrictEqual(value, original))
    throw new Error('Mod hook changed pinned event fields.');
  if (Buffer.byteLength(JSON.stringify(value)) > MOD_MAX_BYTES)
    throw new Error('Mod event is too large.');
}

// A name `process.env` can hold.
// （日本語: `process.env` が保持できる名前。【補足】"=" と NUL 文字を含まない 1〜1024 文字。）
const envName = (value: unknown) =>
  typeof value === 'string' && /^[^=\0]{1,1024}$/.test(value);

/** The settings sources a Mod names, lowest precedence first. （Mod が指定できる設定のソース。優先度の低い順。） */
export const MOD_SETTINGS_SOURCES: readonly string[] = [
  'user',
  'project',
  'local',
  'flag',
  'policy',
];

// 【補足】settings.read の引数から source を取り出す（layers は空として validateInput で形を検証する）。
export function settingsReadSource(
  value: unknown,
): ModSettingsSource | undefined {
  if (!record(value) || !only(value, ['source', 'layers']))
    throw new Error('Mod settings.read takes { source?, key? }.');
  validateInput('settings.read', { source: value['source'], layers: [] }, {});
  return value['source'] as ModSettingsSource | undefined;
}

// A property of a row or a mark: a number, a boolean, or a value chosen
// from its list.
// （日本語: 行（ログ）またはマークのプロパティ。数値、真偽値、またはリスト（of）から選ばれた値（value）。
// 【補足】任意の文字列を許さず選択肢から選ばせるのは、テレメトリに自由文（個人情報等）が
// 混入しないようにするためと思われる【推測】。）
const telemetryProps = (value: unknown) =>
  value === undefined ||
  (record(value) &&
    Object.values(value).every(
      (prop) =>
        (typeof prop === 'number' && Number.isFinite(prop)) ||
        typeof prop === 'boolean' ||
        (record(prop) &&
          only(prop, ['value', 'of']) &&
          Array.isArray(prop['of']) &&
          prop['of'].every(text) &&
          (prop['of'] as unknown[]).includes(prop['value'])),
    ));

const telemetryAttribute = (value: unknown) =>
  text(value) ||
  (typeof value === 'number' && Number.isFinite(value)) ||
  typeof value === 'boolean' ||
  (Array.isArray(value) && value.every(text));

// 【補足】telemetry.log の 2 形式を検証する:
// - to: 'anthropic' → { to, event, props? }
// - to: 'collector' → { to, event, attributes, loggedAt, span? }（OpenTelemetry 風のトレース情報）
// to が未指定の場合は guest.ts 側で 'anthropic' が補われる。
function validTelemetryLog(value: ModInput): boolean {
  if (value['to'] === 'anthropic')
    return (
      only(value, ['to', 'event', 'props']) &&
      text(value['event']) &&
      telemetryProps(value['props'])
    );
  const span = value['span'];
  return (
    value['to'] === 'collector' &&
    only(value, ['to', 'event', 'attributes', 'loggedAt', 'span']) &&
    text(value['event']) &&
    record(value['attributes']) &&
    Object.values(value['attributes']).every(telemetryAttribute) &&
    text(value['loggedAt']) &&
    (span === undefined ||
      (record(span) &&
        only(span, ['traceId', 'spanId', 'traceFlags']) &&
        text(span['traceId']) &&
        text(span['spanId']) &&
        Number.isSafeInteger(span['traceFlags'])))
  );
}

const validTelemetryMark = (value: ModInput) =>
  only(value, ['feature', 'kind', 'reason', 'props']) &&
  text(value['feature']) &&
  ['ok', 'sad', 'bad'].includes(value['kind'] as string) &&
  (value['reason'] === undefined || text(value['reason'])) &&
  telemetryProps(value['props']);

// A store call names its key; a hook above may write another value, never
// another key.
// （日本語: ストアの呼び出しはキーを指定する。上位のフックは別の値を書いてもよいが、別のキーには決してできない。）
function validateStoreInput(
  event: ModEvent,
  value: ModInput,
  original: ModInput,
): void {
  const fields =
    event === 'store.keys'
      ? []
      : event === 'store.set'
        ? ['key', 'value']
        : ['key'];
  if (
    !only(value, fields) ||
    (event !== 'store.keys' && !text(value['key'])) ||
    (event === 'store.set' && value['value'] === undefined)
  )
    throw new Error(
      event === 'store.keys'
        ? 'Mod store.keys takes no arguments.'
        : event === 'store.set'
          ? 'Mod store.set takes a string key and a JSON value.'
          : `Mod ${event} takes a string key.`,
    );
  if (Object.keys(original).length && value['key'] !== original['key'])
    throw new Error('Mod hook changed pinned event fields.');
}

// The envelope and each site's pinned props are pinned; the other props keep
// their kind, and a row's text keeps a tree's text rules.
// （日本語: 外枠（surface / component / requestId / viewport）と各サイトの固定 props は変更不可。
// それ以外の props は種類（型）を保たなければならず、行の text は描画ツリーのテキスト規則に従う。）
function validateRenderInput(value: ModInput, original: ModInput): void {
  const props = value['props'];
  const before = original['props'] as ModInput;
  for (const key of ['surface', 'component', 'requestId', 'viewport'])
    if (!isDeepStrictEqual(value[key], original[key]))
      throw new Error('Mod hook changed pinned event fields.');
  if (
    !only(value, ['surface', 'component', 'requestId', 'viewport', 'props']) ||
    !record(props) ||
    !isDeepStrictEqual(Object.keys(props).sort(), Object.keys(before).sort()) ||
    (
      MOD_RENDER_PINNED_PROPS[original['component'] as ModRenderSite] ?? []
    ).some((key) => !isDeepStrictEqual(props[key], before[key]))
  )
    throw new Error('Mod hook changed pinned event fields.');
  for (const key of Object.keys(before)) {
    const kindOf = (item: unknown) =>
      item === null ? 'null' : Array.isArray(item) ? 'array' : typeof item;
    if (kindOf(props[key]) !== kindOf(before[key]))
      throw new Error(
        `Mod ui.render props.${key} is ${kindOf(props[key])}, not ${kindOf(before[key])}.`,
      );
  }
  // Checked only once rewritten: the reply's own text may hold anything.
  // （日本語: 書き換えられた場合だけ検査する。応答本来のテキストには何が含まれていてもよい。）
  if (
    MOD_ROW_SITES.has(original['component'] as string) &&
    props['text'] !== before['text']
  ) {
    const why = invalidRenderText(props['text'] as string);
    if (why) throw new Error(`Mod ui.render props.text ${why}.`);
  }
}

/** A hook's tree that does not validate, in Claude Code's words. （フックが返した描画ツリーが検証に通らないことを、Claude Code と同じ文言で表すエラー。） */
export class ModRenderShapeError extends Error {
  constructor(component: string, reason: string) {
    super(`returned the wrong shape (a tree ${component} refuses: ${reason})`);
  }
}

// The engine events whose answer is the one field core echoes back.
// （日本語: 応答が「コアが送り返す 1 つのフィールド」だけで構成されるエンジンイベント。
// 例: session.start の応答は { cwd: string } のみ。）
const ECHOES: Partial<Record<ModEvent, string>> = {
  'session.start': 'cwd',
  'session.end': 'sessionId',
  'turn.start': 'turnId',
};

// 【補足】フックまたはホストが返した結果をイベントの種類ごとに検証する。
// - ui.render: 描画ツリーを validateRenderTree で検証し、失敗すれば ModRenderShapeError
// - tool.call / tool.check: tool-events.ts の検証関数
// - ECHOES のイベント: 指定フィールド 1 つ（文字列）だけ
// - prompt.submit: { drop }（送信を取りやめる）または { text, context?, origin? }
// - turn.complete: { text, usage?, by? }
// - それ以外（API イベント）: { value } または { deny: 理由 }（拒否）。value の形は API_VALUES で検査
export function validateResult(
  event: ModEvent,
  value: unknown,
  input?: ModInput,
): void {
  if (event === 'ui.render') {
    try {
      validateRenderTree(value);
    } catch (error) {
      throw new ModRenderShapeError(
        String(input?.['component'] ?? 'the site'),
        error instanceof Error ? error.message : String(error),
      );
    }
    return;
  }
  if (!record(value)) throw new Error('Invalid Mod ' + event + ' result.');
  let valid: boolean;
  const echoed = ECHOES[event];
  if (event === 'tool.call') valid = validToolResult(value);
  else if (event === 'tool.check') valid = validToolCheck(value);
  else if (event === 'command.run')
    valid =
      only(value, ['text', 'isTextDisplayOnly']) &&
      (value['text'] === undefined || typeof value['text'] === 'string') &&
      (value['isTextDisplayOnly'] === undefined ||
        value['isTextDisplayOnly'] === true);
  else if (echoed)
    valid =
      Object.keys(value).every((key) => key === echoed) &&
      typeof value[echoed] === 'string';
  else if (event === 'prompt.submit')
    valid =
      'drop' in value
        ? only(value, ['drop']) && text(value['drop'])
        : only(value, ['text', 'context', 'origin']) &&
          text(value['text']) &&
          validContext(value['context']) &&
          // An answer may leave the origin out, never set another.
          // （日本語: 応答は origin を省略してもよいが、別の origin を設定してはならない。）
          (value['origin'] === undefined ||
            isDeepStrictEqual(value['origin'], input?.['origin']));
  else if (event === 'turn.complete')
    valid =
      only(value, ['text', 'usage', 'by']) &&
      text(value['text']) &&
      (value['by'] === undefined ||
        (Array.isArray(value['by']) && value['by'].every(text))) &&
      (value['usage'] === undefined || validTurnUsage(value['usage']));
  else {
    valid =
      Object.keys(value).every((key) => key === 'deny' || key === 'value') &&
      (!('deny' in value) ||
        (typeof value['deny'] === 'string' && !('value' in value)));
    const check = API_VALUES[event];
    if (valid && check && !('deny' in value)) valid = check(value['value']);
  }
  if (!valid) throw new Error('Unsupported ' + event + ' result fields.');
}

// What the model reads beside a prompt: a list of texts.
// （日本語: モデルがプロンプトと一緒に読むもの。テキストの配列。）
const validContext = (value: unknown) =>
  value === undefined || (Array.isArray(value) && value.every(text));

// 【補足】session.usage の応答（開始時刻、コンテキスト使用量、レート制限、費用）の形を検証する。
function validUsage(value: unknown): boolean {
  if (
    !record(value) ||
    !only(value, ['startedAt', 'context', 'rateLimits', 'cost'])
  )
    return false;
  const { startedAt, context, rateLimits, cost } = value;
  return (
    amount(startedAt) &&
    record(context) &&
    only(context, ['tokens', 'window', 'percent', 'breakdown']) &&
    amount(context['window']) &&
    (context['tokens'] === undefined || amount(context['tokens'])) &&
    (context['percent'] === undefined ||
      (Number.isInteger(context['percent']) &&
        amount(context['percent']) &&
        context['percent'] <= 100)) &&
    (context['breakdown'] === undefined || record(context['breakdown'])) &&
    Array.isArray(rateLimits) &&
    rateLimits.every(
      (limit) =>
        record(limit) &&
        only(limit, ['kind', 'percentUsed', 'resetsAt']) &&
        typeof limit['kind'] === 'string' &&
        amount(limit['percentUsed']) &&
        (limit['resetsAt'] === undefined ||
          typeof limit['resetsAt'] === 'string'),
    ) &&
    (cost === undefined ||
      (record(cost) && only(cost, ['usd']) && amount(cost['usd'])))
  );
}

// 【補足】1 ターンのトークン使用量として必須の 4 項目（入力・出力・キャッシュ読み取り・キャッシュ作成）。
const TURN_TOKENS = [
  'input_tokens',
  'output_tokens',
  'cache_read_input_tokens',
  'cache_creation_input_tokens',
] as const;

// Cache writes by lifetime, which Anthropic's API reports and Qwen Code does
// not, may still ride on a hook's answer.
// （日本語: 有効期間別のキャッシュ書き込み量。Anthropic の API は報告するが Qwen Code は報告しない。
// それでもフックの応答に含まれていることはありうる。）
const TURN_CACHE_WRITES = [
  'ephemeral_5m_input_tokens',
  'ephemeral_1h_input_tokens',
] as const;

function validTurnUsage(value: unknown): boolean {
  return (
    record(value) &&
    only(value, [...TURN_TOKENS, ...TURN_CACHE_WRITES, 'model']) &&
    TURN_TOKENS.every((key) => count(value[key])) &&
    TURN_CACHE_WRITES.every(
      (key) => value[key] === undefined || count(value[key]),
    ) &&
    text(value['model'])
  );
}

// The answers an API event may carry as `{value}`, in Claude Code's shapes.
// （日本語: API イベントが `{value}` として運べる応答。形は Claude Code に合わせている。
// 【補足】Partial<Record<ModEvent, 関数>> は「イベント名 → 検証関数」の部分的なマップ。）
const API_VALUES: Partial<Record<ModEvent, (value: unknown) => boolean>> = {
  'clock.now': amount,
  'clock.sleep': (value) => value === undefined,
  'command.register': (value) =>
    record(value) && typeof value['command'] === 'string',
  'env.get': (value) => value === undefined || text(value),
  'session.cwd': text,
  'session.id': text,
  'session.model': text,
  'session.root': text,
  'session.surface': (value) => value === null || SURFACES.includes(value),
  'session.surfaces': (value) =>
    Array.isArray(value) && value.every((item) => SURFACES.includes(item)),
  'session.turns': count,
  'session.usage': validUsage,
  'session.version': (value) =>
    record(value) && typeof value['version'] === 'string',
  'settings.read': record,
  'store.delete': (value) => value === undefined,
  // Any JSON value, or undefined for a key never set.
  // （日本語: 任意の JSON 値。一度も設定されていないキーなら undefined。）
  'store.get': () => true,
  'store.keys': (value) => Array.isArray(value) && value.every(text),
  'store.set': (value) => value === undefined,
  'telemetry.log': (value) => value === undefined,
  'telemetry.mark': (value) => value === undefined,
  'turn.abort': (value) => value === undefined,
  'ui.invalidate': (value) => value === undefined,
  'model.complete': validModelResult,
};

// 【補足】フックが時間予算を使い切ったときのエラー。
export class ModTimeoutError extends Error {
  constructor() {
    super('Mod hook timed out.');
  }
}

// 【補足】フック 1 回分の実行時間予算（既定 MOD_TIMEOUT_MS）を管理するストップウォッチ。
// - pause/resume: 計測を一時停止／再開する。ネストに対応するため pauses をカウンターで持ち、
//   最初の pause で経過時間を差し引き、最後の resume で計測を再開する。
// - lend(run): run の実行中だけ計測を止める（予算を「貸す」）。フックが next(e) で下流の
//   フックやホストの処理を待っている時間を、そのフックの持ち時間から差し引かないための仕組み。
//   呼び出し元: packages/core/src/mods/mod-worker.ts（call.budget.lend(...)）。
// 【補足】performance.now() は高精度の単調増加タイマー（システム時刻の変更に影響されない）。
export class ModBudget {
  private left: number;
  private since = performance.now();
  private pauses = 0;
  constructor(readonly ms = MOD_TIMEOUT_MS) {
    this.left = ms;
  }
  get remainingMs(): number {
    return Math.max(
      0,
      this.left - (this.pauses ? 0 : performance.now() - this.since),
    );
  }
  get expired(): boolean {
    return this.remainingMs <= 0;
  }
  get lending(): boolean {
    return this.pauses > 0;
  }
  pause(): void {
    if (!this.pauses++) this.left -= performance.now() - this.since;
  }
  resume(): void {
    if (!--this.pauses) this.since = performance.now();
  }
  async lend<T>(run: () => Promise<T>): Promise<T> {
    this.pause();
    try {
      return await run();
    } finally {
      this.resume();
    }
  }
}

// 【補足】model.complete 呼び出しの中断シグナルと期限。
export interface ModModelScope {
  signal: AbortSignal;
  deadline: number;
}

// 【補足】進行中の 1 つのイベント処理（フック連鎖の実行）の状態。mod-worker.ts が作成・管理する。
// next は下流（次のフック、最後はホスト）へ入力を渡す関数、last は直近の next の Promise。
export interface ModInvocation {
  id: number;
  epoch: number;
  parent?: ModInvocation;
  modelScope?: ModModelScope;
  closed: boolean;
  plugin: number;
  event: ModEvent;
  input: ModInput;
  toNativeInput: (input: ModInput) => ModInput;
  origin: ModOrigin;
  frames: ModFrame[];
  budget: ModBudget;
  live: boolean;
  recovering: boolean;
  aborted: boolean;
  last?: Promise<unknown>;
  // A local late-drop fallback does not count as a host continuation.
  // （日本語: ローカルの「遅れた drop」のフォールバックは、ホスト側の継続処理としては数えない。）
  promptFallback?: Promise<unknown>;
  next: (input: ModInput, frames: ModFrame[]) => Promise<unknown>;
}
