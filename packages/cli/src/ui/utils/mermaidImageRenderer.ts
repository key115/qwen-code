/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

// 【補足】このファイルの役割: Markdown 中の Mermaid 図（```mermaid ブロック）を、外部ツールで
// PNG 画像にしてから端末へ「画像として」表示するためのデータを作る。処理の流れ:
//   1. 環境変数と端末種別から表示方式を決める（Kitty / iTerm2 の画像プロトコル、または chafa による ANSI 文字化）
//   2. Mermaid CLI（mmdc。無ければ許可時のみ npx 経由）を子プロセスで起動して PNG を生成
//   3. PNG の縦横比と端末の幅・高さから表示セル数を計算し、エスケープシーケンスや ANSI 行に変換
//   4. 結果を LRU（最近使ったものを残す）キャッシュに保存して再計算を避ける
// 主な呼び出し元: ./MermaidDiagram.tsx（renderMermaidImageAsync）。Kitty 画像のエンコード等の部品は
// ./terminal-image-renderer.ts からも再利用される。画像化できない場合は ./mermaidVisualRenderer.ts の
// テキスト図にフォールバックする（判断は MermaidDiagram.tsx 側）。
// 【補足】既定では無効（QWEN_CODE_MERMAID_IMAGE_RENDERING=1 等で有効化）。外部プロセス起動を伴うため、
// 子プロセスに渡す環境変数を許可リストで絞る・ローカルの node_modules/.bin を既定で無視するなど、
// セキュリティ上の制限が多数入っている。

// 【補足】端末の画像表示プロトコル。TypeScript の文字列リテラルのユニオン型（Java の enum に近いが、
// 実体はただの文字列）。
export type TerminalImageProtocol = 'kitty' | 'iterm2';

// 【補足】レンダリング入力。source は Mermaid のソース、contentWidth は表示に使える列数、
// availableTerminalHeight は使える行数の上限（未指定なら既定値）、env は参照する環境変数
// （テストで差し替え可能にするため引数化）、signal は中断用の AbortSignal（非同期版のみ使用）。
export interface MermaidImageRenderOptions {
  source: string;
  contentWidth: number;
  availableTerminalHeight?: number;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
}

// 【補足】結果は kind で区別する 3 種類の「判別可能なユニオン型（discriminated union）」:
//   - 'terminal-image': 端末へそのまま書き込む画像エスケープシーケンス（sequence）と占有行数（rows）。
//     Kitty の場合は placeholder（Unicode プレースホルダー文字の行）も持つ。
//   - 'ansi': chafa が出力した色付き文字の行（lines）。
//   - 'unavailable': 画像化できなかった理由。showReason が false ならユーザーに理由を表示しない。
// Java ならサブクラス＋instanceof で書くところを、TS では kind の値で型を絞り込む（narrowing）。
export interface MermaidTerminalImageResult {
  kind: 'terminal-image';
  title: string;
  sequence: string;
  rows: number;
  protocol: TerminalImageProtocol;
  placeholder?: KittyImagePlaceholder;
}

export interface MermaidAnsiImageResult {
  kind: 'ansi';
  title: string;
  lines: string[];
}

export interface MermaidImageUnavailableResult {
  kind: 'unavailable';
  reason: string;
  showReason?: boolean;
}

export type MermaidImageRenderResult =
  | MermaidTerminalImageResult
  | MermaidAnsiImageResult
  | MermaidImageUnavailableResult;

interface PngSize {
  width: number;
  height: number;
}

// 【補足】Kitty の「Unicode プレースホルダー」方式で画像を表示するための情報。
// 画像本体は仮想配置（U=1）で端末に送っておき、テキスト側には特殊文字 U+10EEEE を並べた行（lines）を
// 前景色 color（画像 ID を 24bit の色として表現したもの）で描画すると、端末がそのセル位置に画像を描く。
// テキストとして扱えるため Ink のレイアウト・スクロールと共存できるのが利点。
export interface KittyImagePlaceholder {
  color: string;
  imageId: number;
  lines: string[];
}

// 【補足】各種上限値。結果キャッシュ／PNG キャッシュの件数・バイト数上限、レンダリングのタイムアウト
// （既定 8 秒、最大 60 秒）、mmdc に渡す描画幅（px）、PNG の最大サイズ、子プロセス出力の最大文字数など。
// 外部プロセスの暴走やメモリ肥大を防ぐためのガード。
const CACHE_LIMIT = 40;
const PNG_CACHE_LIMIT = 20;
const CACHE_BYTE_LIMIT = 32 * 1024 * 1024;
const PNG_CACHE_BYTE_LIMIT = 32 * 1024 * 1024;
const DEFAULT_RENDER_TIMEOUT_MS = 8000;
const DEFAULT_MERMAID_RENDER_WIDTH = 1280;
const MAX_MERMAID_PNG_BYTES = 8 * 1024 * 1024;
const MAX_RENDERER_OUTPUT_CHARS = 16 * 1024;
const MAX_RENDER_TIMEOUT_MS = 60_000;
const OUTPUT_TRUNCATION_MARKER = '\n... renderer output truncated ...';
const NPX_MERMAID_CLI = 'npx:@mermaid-js/mermaid-cli@11.12.0';
const PNG_SIGNATURE = '89504e470d0a1a0a';
const KITTY_PLACEHOLDER = '\u{10EEEE}';
// 【補足】mmdc / chafa の子プロセスへ引き継ぐ環境変数の許可リスト。API キー等の秘密情報を含む
// 親プロセスの環境変数を外部ツールへ渡さないため、実行に必要なもの（PATH、一時ディレクトリ、
// ヘッドレスブラウザ（Chrome / Puppeteer / Playwright）の場所など）だけを通す。
// `as const` は配列を読み取り専用のリテラル型タプルにする TS 構文（Java の final より強い不変化）。
const RENDERER_ENV_ALLOWLIST = [
  'PATH',
  'PATHEXT',
  'HOME',
  'USERPROFILE',
  'TMPDIR',
  'TMP',
  'TEMP',
  'SystemRoot',
  'WINDIR',
  'COMSPEC',
  'LOCALAPPDATA',
  'APPDATA',
  'CHROME_PATH',
  'PUPPETEER_EXECUTABLE_PATH',
  'PUPPETEER_CACHE_DIR',
  'PLAYWRIGHT_BROWSERS_PATH',
] as const;
// 【補足】Kitty プロトコル仕様で定められた「行・列番号を表す結合文字（combining diacritics）」の表。
// プレースホルダー文字 U+10EEEE の後ろに、行番号に対応する文字と列番号に対応する文字を付けることで、
// 端末は「画像のどの行・列の断片をこのセルに描くか」を判断する。表の長さが表示可能な最大行数・列数になる。
const KITTY_PLACEHOLDER_DIACRITICS = [
  '\u{305}',
  '\u{30D}',
  '\u{30E}',
  '\u{310}',
  '\u{312}',
  '\u{33D}',
  '\u{33E}',
  '\u{33F}',
  '\u{346}',
  '\u{34A}',
  '\u{34B}',
  '\u{34C}',
  '\u{350}',
  '\u{351}',
  '\u{352}',
  '\u{357}',
  '\u{35B}',
  '\u{363}',
  '\u{364}',
  '\u{365}',
  '\u{366}',
  '\u{367}',
  '\u{368}',
  '\u{369}',
  '\u{36A}',
  '\u{36B}',
  '\u{36C}',
  '\u{36D}',
  '\u{36E}',
  '\u{36F}',
  '\u{483}',
  '\u{484}',
  '\u{485}',
  '\u{486}',
  '\u{487}',
  '\u{592}',
  '\u{593}',
  '\u{594}',
  '\u{595}',
  '\u{597}',
  '\u{598}',
  '\u{599}',
  '\u{59C}',
  '\u{59D}',
  '\u{59E}',
  '\u{59F}',
  '\u{5A0}',
  '\u{5A1}',
  '\u{5A8}',
  '\u{5A9}',
  '\u{5AB}',
  '\u{5AC}',
  '\u{5AF}',
  '\u{5C4}',
  '\u{610}',
  '\u{611}',
  '\u{612}',
  '\u{613}',
  '\u{614}',
  '\u{615}',
  '\u{616}',
  '\u{617}',
  '\u{657}',
  '\u{658}',
  '\u{659}',
  '\u{65A}',
  '\u{65B}',
  '\u{65D}',
  '\u{65E}',
  '\u{6D6}',
  '\u{6D7}',
  '\u{6D8}',
  '\u{6D9}',
  '\u{6DA}',
  '\u{6DB}',
  '\u{6DC}',
  '\u{6DF}',
  '\u{6E0}',
  '\u{6E1}',
  '\u{6E2}',
  '\u{6E4}',
  '\u{6E7}',
  '\u{6E8}',
  '\u{6EB}',
  '\u{6EC}',
  '\u{730}',
  '\u{732}',
  '\u{733}',
  '\u{735}',
  '\u{736}',
  '\u{73A}',
  '\u{73D}',
  '\u{73F}',
  '\u{740}',
  '\u{741}',
  '\u{743}',
  '\u{745}',
  '\u{747}',
  '\u{749}',
  '\u{74A}',
  '\u{7EB}',
  '\u{7EC}',
  '\u{7ED}',
  '\u{7EE}',
  '\u{7EF}',
  '\u{7F0}',
  '\u{7F1}',
  '\u{7F3}',
  '\u{816}',
  '\u{817}',
  '\u{818}',
  '\u{819}',
  '\u{81B}',
  '\u{81C}',
  '\u{81D}',
  '\u{81E}',
  '\u{81F}',
  '\u{820}',
  '\u{821}',
  '\u{822}',
  '\u{823}',
  '\u{825}',
  '\u{826}',
  '\u{827}',
  '\u{829}',
  '\u{82A}',
  '\u{82B}',
  '\u{82C}',
];
// 【補足】モジュールスコープ（プロセス全体で 1 つ）のキャッシュ。Map は挿入順を保つため、
// 取得時に delete→set で末尾へ移動し、先頭（最も古い）から追い出すことで LRU として使っている。
// cachedResults は最終結果（幅・高さ・表示方式ごと）、cachedPngResults は mmdc の PNG 生成結果
// （幅が変わっても PNG は使い回せるよう別キャッシュにしている）。*Bytes は合計サイズの概算。
const cachedResults = new Map<string, MermaidImageRenderResult>();
const cachedPngResults = new Map<
  string,
  { ok: true; png: Buffer } | { ok: false; error: string }
>();
let cachedResultsBytes = 0;
let cachedPngResultsBytes = 0;

// 【補足】環境変数から、使える端末画像プロトコルを判定する。判定順:
//   1. QWEN_CODE_DISABLE_MERMAID_IMAGES=1、または QWEN_CODE_MERMAID_IMAGE_PROTOCOL=off/none/0 → null（無効）
//   2. 標準出力が TTY でない、tmux 内、SSH 越し → null（エスケープシーケンスが正しく届かない恐れがあるため）
//   3. QWEN_CODE_MERMAID_IMAGE_PROTOCOL で kitty / iterm(2) を明示されていればそれを使う
//   4. KITTY_WINDOW_ID や TERM / TERM_PROGRAM から自動判定（Kitty・Ghostty → kitty、iTerm・WezTerm → iterm2）
// null の場合、呼び出し側は chafa（ANSI 文字化）を探しに行く。
// 【補足】`?.` はオプショナルチェーン（左辺が null/undefined なら undefined を返す）、`??` は
// null/undefined のときだけ右辺を使う演算子（Java の Optional.orElse に近い）。
export function detectTerminalImageProtocol(
  env: NodeJS.ProcessEnv = process.env,
): TerminalImageProtocol | null {
  if (env['QWEN_CODE_DISABLE_MERMAID_IMAGES'] === '1') {
    return null;
  }

  const forced = env['QWEN_CODE_MERMAID_IMAGE_PROTOCOL']?.toLowerCase();
  if (forced === 'off' || forced === 'none' || forced === '0') {
    return null;
  }

  if (
    !process.stdout.isTTY ||
    env['TMUX'] ||
    env['SSH_TTY'] ||
    env['SSH_CLIENT']
  ) {
    return null;
  }

  if (forced) {
    if (forced === 'kitty') return 'kitty';
    if (forced === 'iterm' || forced === 'iterm2') return 'iterm2';
  }

  const term = env['TERM']?.toLowerCase() ?? '';
  const termProgram = env['TERM_PROGRAM']?.toLowerCase() ?? '';

  if (
    env['KITTY_WINDOW_ID'] ||
    term.includes('kitty') ||
    termProgram.includes('ghostty')
  ) {
    return 'kitty';
  }

  if (termProgram === 'iterm.app' || termProgram.includes('wezterm')) {
    return 'iterm2';
  }

  return null;
}

// 【補足】iTerm2 の独自エスケープシーケンス（OSC 1337 File=...）で PNG をインライン表示する文字列を作る。
// 画像データは base64 で埋め込み、幅（セル数）と高さ（行数）を指定して縦横比は維持させる。
export function encodeITerm2InlineImage(
  png: Buffer,
  widthCells: number,
  rows: number,
): string {
  return `\u001b]1337;File=inline=1;width=${widthCells};height=${rows};preserveAspectRatio=1:${png.toString(
    'base64',
  )}\u0007`;
}

// 【補足】Kitty グラフィックスプロトコルで、カーソル位置に PNG を直接表示する（a=T: 送信して表示、
// f=100: PNG 形式、c/r: 列数・行数）。
// 【補足】本体の処理では未使用で、mermaidImageRenderer.test.ts からのみ参照されている。
export function encodeKittyImage(
  png: Buffer,
  widthCells: number,
  rows: number,
): string {
  return encodeKittyImageCommand(png, `a=T,f=100,c=${widthCells},r=${rows}`);
}

// 【補足】Kitty の「仮想配置（virtual placement）」として画像を送る。i=画像 ID、q=2 は端末からの
// 応答を抑止、U=1 は Unicode プレースホルダーで表示位置を指定する方式。実際の表示位置は
// buildKittyPlaceholder() が作るプレースホルダー文字列を Ink で描画した場所になる。
export function encodeKittyVirtualImage(
  png: Buffer,
  imageId: number,
  widthCells: number,
  rows: number,
): string {
  return encodeKittyImageCommand(
    png,
    `a=T,f=100,i=${imageId},q=2,U=1,c=${widthCells},r=${rows}`,
  );
}

// 【補足】Kitty の APC コマンド（ESC _G ... ESC \）を組み立てる。base64 データを 4096 文字ずつの
// チャンクに分割し、続きがあれば m=1、最後のチャンクは m=0 を付ける（プロトコルの分割送信仕様）。
// 制御パラメーター（firstControl）は最初のチャンクにだけ付ける。
function encodeKittyImageCommand(png: Buffer, firstControl: string): string {
  const encoded = png.toString('base64');
  const chunkSize = 4096;
  const chunks: string[] = [];

  for (let offset = 0; offset < encoded.length; offset += chunkSize) {
    const chunk = encoded.slice(offset, offset + chunkSize);
    const hasMore = offset + chunkSize < encoded.length;
    const control =
      offset === 0
        ? `${firstControl},m=${hasMore ? 1 : 0}`
        : `m=${hasMore ? 1 : 0}`;
    chunks.push(`\u001b_G${control};${chunk}\u001b\\`);
  }

  return chunks.join('');
}

// 【補足】Kitty の Unicode プレースホルダー行を作る。各セルは
// 「U+10EEEE + 行番号の結合文字 + 列番号の結合文字」の 3 コードポイント。行数・列数は結合文字表の
// 長さで頭打ちにする。color は画像 ID を 6 桁 16 進の色（#rrggbb）にしたもので、この前景色で描くと
// 端末がどの画像を描くかを識別する。
export function buildKittyPlaceholder(
  imageId: number,
  widthCells: number,
  rows: number,
): KittyImagePlaceholder {
  const clampedRows = Math.min(rows, KITTY_PLACEHOLDER_DIACRITICS.length);
  const clampedWidth = Math.min(
    widthCells,
    KITTY_PLACEHOLDER_DIACRITICS.length,
  );
  const lines = Array.from({ length: clampedRows }, (_, row) => {
    const rowDiacritic = KITTY_PLACEHOLDER_DIACRITICS[row];
    const cells = Array.from({ length: clampedWidth }, (_, column) => {
      const columnDiacritic = KITTY_PLACEHOLDER_DIACRITICS[column];
      return `${KITTY_PLACEHOLDER}${rowDiacritic}${columnDiacritic}`;
    });
    return cells.join('');
  });

  return {
    color: `#${imageId.toString(16).padStart(6, '0')}`,
    imageId,
    lines,
  };
}

// 【補足】PNG のヘッダーから画像の幅・高さ（px）を読む。先頭 8 バイトが PNG シグネチャで、
// 直後の IHDR チャンクのオフセット 16〜23 に幅・高さがビッグエンディアンの 32bit 整数で入っている。
// PNG でなければ null。
export function readPngSize(png: Buffer): PngSize | null {
  if (png.length < 24 || png.subarray(0, 8).toString('hex') !== PNG_SIGNATURE) {
    return null;
  }

  return {
    width: png.readUInt32BE(16),
    height: png.readUInt32BE(20),
  };
}

function isMermaidImageRenderingDisabled(env: NodeJS.ProcessEnv): boolean {
  return env['QWEN_CODE_DISABLE_MERMAID_IMAGES'] === '1';
}

function unavailableImageRenderingDisabled(): MermaidImageUnavailableResult {
  return {
    kind: 'unavailable',
    reason:
      'Mermaid image rendering is disabled via QWEN_CODE_DISABLE_MERMAID_IMAGES.',
  };
}

/**
 * @internal Test-oriented sync renderer; the interactive TUI uses the async
 * renderer to keep external processes outside React render.
 *
 * 日本語
 * テスト向けの同期版レンダラー。対話型 TUI では、外部プロセスの実行を React の描画処理の外に
 * 置くため、非同期版（renderMermaidImageAsync）を使う。
 * 【補足】spawnSync で子プロセスの終了まで待つため、描画中に呼ぶとイベントループ全体が止まる。
 * 処理の流れは非同期版とほぼ同じ（ただし同期版は iTerm2 も許可する）。
 */
export function renderMermaidImageSync({
  source,
  contentWidth,
  availableTerminalHeight,
  env = process.env,
}: MermaidImageRenderOptions): MermaidImageRenderResult {
  if (isMermaidImageRenderingDisabled(env)) {
    return unavailableImageRenderingDisabled();
  }

  const imageRendering = env['QWEN_CODE_MERMAID_IMAGE_RENDERING'];
  if (
    imageRendering !== '1' &&
    imageRendering?.toLowerCase() !== 'on' &&
    imageRendering?.toLowerCase() !== 'true'
  ) {
    return {
      kind: 'unavailable',
      reason:
        'Mermaid image rendering is disabled by default. Set QWEN_CODE_MERMAID_IMAGE_RENDERING=1 to enable external renderers.',
      showReason: false,
    };
  }

  const protocol = detectTerminalImageProtocol(env);
  const chafa = protocol ? null : findExecutable('chafa', env);
  if (!protocol && !chafa) {
    return {
      kind: 'unavailable',
      reason:
        'No supported terminal image protocol or chafa renderer was detected.',
    };
  }

  const mmdc = findMmdc(env);
  if (!mmdc) {
    return {
      kind: 'unavailable',
      reason:
        'Mermaid CLI (mmdc) was not found. Install @mermaid-js/mermaid-cli, set QWEN_CODE_MERMAID_MMD_CLI, or set QWEN_CODE_MERMAID_ALLOW_NPX=1.',
    };
  }

  const cacheKey = createCacheKey(
    source,
    contentWidth,
    availableTerminalHeight,
    protocol ?? `chafa:${chafa}`,
    mmdc,
    env,
  );
  const cached = getResultCache(cacheKey);
  if (cached) return cached;

  const pngCacheKey = createPngCacheKey(source, mmdc, env);
  const cachedPng = getPngCache(pngCacheKey);
  const rendered =
    cachedPng ?? rememberPng(pngCacheKey, renderPngWithMmdc(source, mmdc, env));
  if (!rendered.ok) {
    return remember(cacheKey, {
      kind: 'unavailable',
      reason: rendered.error,
    });
  }

  const pngSize = readPngSize(rendered.png);
  if (!pngSize) {
    return remember(cacheKey, {
      kind: 'unavailable',
      reason: 'Mermaid CLI did not produce a valid PNG.',
    });
  }

  const imageShape = fitImageToTerminal(
    pngSize,
    contentWidth,
    availableTerminalHeight,
    env,
  );

  if (protocol) {
    const imageId =
      protocol === 'kitty'
        ? createKittyImageId(rendered.png, imageShape)
        : undefined;
    const sequence =
      protocol === 'kitty'
        ? encodeKittyVirtualImage(
            rendered.png,
            imageId!,
            imageShape.widthCells,
            imageShape.rows,
          )
        : encodeITerm2InlineImage(
            rendered.png,
            imageShape.widthCells,
            imageShape.rows,
          );
    return remember(cacheKey, {
      kind: 'terminal-image',
      title: `Mermaid diagram image (${protocol})`,
      sequence,
      rows: imageShape.rows,
      protocol,
      placeholder:
        protocol === 'kitty'
          ? buildKittyPlaceholder(
              imageId!,
              imageShape.widthCells,
              imageShape.rows,
            )
          : undefined,
    });
  }

  const ansi = renderPngWithChafa(
    rendered.png,
    imageShape.widthCells,
    imageShape.rows,
    chafa!,
    env,
  );
  if (!ansi.ok) {
    return remember(cacheKey, {
      kind: 'unavailable',
      reason: ansi.error,
    });
  }

  return remember(cacheKey, {
    kind: 'ansi',
    title: 'Mermaid diagram image (ANSI)',
    lines: ansi.output.split(/\r?\n/).filter((line) => line.length > 0),
  });
}

// 【補足】対話型 TUI 用の非同期レンダラー。./MermaidDiagram.tsx の useEffect から呼ばれ、
// 入力が変わると AbortController 経由で signal が中断される。処理手順:
//   1. 無効化設定・オプトイン（QWEN_CODE_MERMAID_IMAGE_RENDERING）を確認
//   2. 画像プロトコル判定。iTerm2 はカーソル位置の競合を避けるため非同期経路では不可
//   3. プロトコルが無ければ chafa を探す。どちらも無ければ unavailable
//   4. mmdc を探す → 結果キャッシュを確認 → PNG キャッシュを確認 → 無ければ mmdc で PNG 生成
//   5. PNG サイズから表示セル数を決め、Kitty シーケンス or chafa の ANSI 行に変換してキャッシュへ
// 【補足】中断（signal.aborted）された場合の失敗結果はキャッシュしない。中断は入力が変わっただけで
// 「描画不能」ではないため、キャッシュすると次回以降も誤って unavailable を返してしまう。
// 引数の `{ source, ..., env = process.env }` は分割代入＋デフォルト値（Java には無い構文）。
export async function renderMermaidImageAsync({
  source,
  contentWidth,
  availableTerminalHeight,
  env = process.env,
  signal,
}: MermaidImageRenderOptions): Promise<MermaidImageRenderResult> {
  if (isMermaidImageRenderingDisabled(env)) {
    return unavailableImageRenderingDisabled();
  }

  // 【補足】画像レンダリングは明示的なオプトイン制。'1' / 'on' / 'true' 以外なら理由を出さずに諦める
  // （showReason: false。通常はテキスト図にフォールバックするだけなのでノイズを出さない）。
  const imageRendering = env['QWEN_CODE_MERMAID_IMAGE_RENDERING'];
  if (
    imageRendering !== '1' &&
    imageRendering?.toLowerCase() !== 'on' &&
    imageRendering?.toLowerCase() !== 'true'
  ) {
    return {
      kind: 'unavailable',
      reason:
        'Mermaid image rendering is disabled by default. Set QWEN_CODE_MERMAID_IMAGE_RENDERING=1 to enable external renderers.',
      showReason: false,
    };
  }

  const protocol = detectTerminalImageProtocol(env);
  if (protocol === 'iterm2') {
    return {
      kind: 'unavailable',
      reason:
        'iTerm2 inline image rendering is disabled in the async TUI path to avoid cursor-position races.',
      showReason: false,
    };
  }

  const chafa = protocol ? null : findExecutable('chafa', env);
  if (!protocol && !chafa) {
    return {
      kind: 'unavailable',
      reason:
        'No supported terminal image protocol or chafa renderer was detected.',
    };
  }

  const mmdc = findMmdc(env);
  if (!mmdc) {
    return {
      kind: 'unavailable',
      reason:
        'Mermaid CLI (mmdc) was not found. Install @mermaid-js/mermaid-cli, set QWEN_CODE_MERMAID_MMD_CLI, or set QWEN_CODE_MERMAID_ALLOW_NPX=1.',
    };
  }

  const cacheKey = createCacheKey(
    source,
    contentWidth,
    availableTerminalHeight,
    protocol ?? `chafa:${chafa}`,
    mmdc,
    env,
  );
  const cached = getResultCache(cacheKey);
  if (cached) return cached;

  const pngCacheKey = createPngCacheKey(source, mmdc, env);
  const cachedPng = getPngCache(pngCacheKey);
  let rendered = cachedPng;
  // 【補足】PNG キャッシュに無ければ mmdc を起動する。中断済みなら結果をキャッシュに入れない。
  if (!rendered) {
    const nextRendered = await renderPngWithMmdcAsync(
      source,
      mmdc,
      env,
      signal,
    );
    rendered = signal?.aborted
      ? nextRendered
      : rememberPng(pngCacheKey, nextRendered);
  }
  if (!rendered.ok) {
    if (signal?.aborted) {
      return {
        kind: 'unavailable',
        reason: rendered.error,
      };
    }
    return remember(cacheKey, {
      kind: 'unavailable',
      reason: rendered.error,
    });
  }

  const pngSize = readPngSize(rendered.png);
  if (!pngSize) {
    return remember(cacheKey, {
      kind: 'unavailable',
      reason: 'Mermaid CLI did not produce a valid PNG.',
    });
  }

  const imageShape = fitImageToTerminal(
    pngSize,
    contentWidth,
    availableTerminalHeight,
    env,
  );

  if (protocol) {
    const imageId =
      protocol === 'kitty'
        ? createKittyImageId(rendered.png, imageShape)
        : undefined;
    const sequence =
      protocol === 'kitty'
        ? encodeKittyVirtualImage(
            rendered.png,
            imageId!,
            imageShape.widthCells,
            imageShape.rows,
          )
        : encodeITerm2InlineImage(
            rendered.png,
            imageShape.widthCells,
            imageShape.rows,
          );
    return remember(cacheKey, {
      kind: 'terminal-image',
      title: `Mermaid diagram image (${protocol})`,
      sequence,
      rows: imageShape.rows,
      protocol,
      placeholder:
        protocol === 'kitty'
          ? buildKittyPlaceholder(
              imageId!,
              imageShape.widthCells,
              imageShape.rows,
            )
          : undefined,
    });
  }

  const ansi = await renderPngWithChafaAsync(
    rendered.png,
    imageShape.widthCells,
    imageShape.rows,
    chafa!,
    env,
    signal,
  );
  if (!ansi.ok) {
    if (signal?.aborted) {
      return {
        kind: 'unavailable',
        reason: ansi.error,
      };
    }
    return remember(cacheKey, {
      kind: 'unavailable',
      reason: ansi.error,
    });
  }

  return remember(cacheKey, {
    kind: 'ansi',
    title: 'Mermaid diagram image (ANSI)',
    lines: ansi.output.split(/\r?\n/).filter((line) => line.length > 0),
  });
}

// 【補足】Kitty の画像 ID を、PNG の内容と表示サイズの SHA-256 ハッシュ先頭 3 バイト（24bit）から
// 決定的に作る。同じ図・同じサイズなら同じ ID になり、プレースホルダーの色（#rrggbb）にも収まる。
// ID 0 は無効値として扱われるため 1 に置き換える。
function createKittyImageId(
  png: Buffer,
  imageShape: { widthCells: number; rows: number },
): number {
  const hash = crypto
    .createHash('sha256')
    .update(png)
    .update('\0')
    .update(String(imageShape.widthCells))
    .update('\0')
    .update(String(imageShape.rows))
    .digest();
  const id = hash.readUIntBE(0, 3);
  return id === 0 ? 1 : id;
}

// 【補足】キャッシュ取得。ヒットしたら delete→set で Map の末尾（最新）へ移し、LRU の順序を更新する。
function getResultCache(key: string): MermaidImageRenderResult | undefined {
  const cached = cachedResults.get(key);
  if (cached) {
    cachedResults.delete(key);
    cachedResults.set(key, cached);
  }
  return cached;
}

function getPngCache(
  key: string,
): { ok: true; png: Buffer } | { ok: false; error: string } | undefined {
  const cached = cachedPngResults.get(key);
  if (cached) {
    cachedPngResults.delete(key);
    cachedPngResults.set(key, cached);
  }
  return cached;
}

// 【補足】キャッシュキーは各要素を '\0' 区切りで SHA-256 に通したもの（区切りを入れることで
// "ab"+"c" と "a"+"bc" が同じキーになる衝突を防ぐ）。PNG キーはソース・mmdc・描画幅だけ、
// 結果キーは端末の幅・高さ・表示方式・セル縦横比も含む。
function createPngCacheKey(
  source: string,
  mmdc: string,
  env: NodeJS.ProcessEnv,
): string {
  return crypto
    .createHash('sha256')
    .update(source)
    .update('\0')
    .update(mmdc)
    .update('\0')
    .update(String(getMermaidRenderWidth(env)))
    .digest('hex');
}

function createCacheKey(
  source: string,
  contentWidth: number,
  availableTerminalHeight: number | undefined,
  renderer: string,
  mmdc: string,
  env: NodeJS.ProcessEnv,
): string {
  return crypto
    .createHash('sha256')
    .update(source)
    .update('\0')
    .update(String(contentWidth))
    .update('\0')
    .update(String(availableTerminalHeight ?? 'auto'))
    .update('\0')
    .update(renderer)
    .update('\0')
    .update(mmdc)
    .update('\0')
    .update(String(getMermaidCellAspectRatio(env)))
    .digest('hex');
}

// 【補足】結果をキャッシュに保存して、そのまま返す。単体で上限を超える巨大な結果は保存しない。
// 保存後、件数またはバイト数が上限を超えていれば先頭（最も古い）から追い出す。
// ジェネリクス `<T extends ...>` により、渡した結果の具体的な型（例: 'ansi' の結果）を保ったまま返せる。
function remember<T extends MermaidImageRenderResult>(
  key: string,
  result: T,
): T {
  const resultBytes = estimateResultBytes(result);
  if (resultBytes > CACHE_BYTE_LIMIT) {
    cachedResults.delete(key);
    return result;
  }

  const existing = cachedResults.get(key);
  if (existing) {
    cachedResultsBytes -= estimateResultBytes(existing);
  }
  cachedResults.set(key, result);
  cachedResultsBytes += resultBytes;
  while (
    cachedResults.size > CACHE_LIMIT ||
    cachedResultsBytes > CACHE_BYTE_LIMIT
  ) {
    const oldest = cachedResults.keys().next().value;
    if (!oldest) break;
    const oldestResult = cachedResults.get(oldest);
    if (oldestResult) {
      cachedResultsBytes -= estimateResultBytes(oldestResult);
    }
    cachedResults.delete(oldest);
  }
  return result;
}

function rememberPng<
  T extends { ok: true; png: Buffer } | { ok: false; error: string },
>(key: string, result: T): T {
  const resultBytes = estimatePngResultBytes(result);
  if (resultBytes > PNG_CACHE_BYTE_LIMIT) {
    cachedPngResults.delete(key);
    return result;
  }

  const existing = cachedPngResults.get(key);
  if (existing) {
    cachedPngResultsBytes -= estimatePngResultBytes(existing);
  }
  cachedPngResults.set(key, result);
  cachedPngResultsBytes += resultBytes;
  while (
    cachedPngResults.size > PNG_CACHE_LIMIT ||
    cachedPngResultsBytes > PNG_CACHE_BYTE_LIMIT
  ) {
    const oldest = cachedPngResults.keys().next().value;
    if (!oldest) break;
    const oldestResult = cachedPngResults.get(oldest);
    if (oldestResult) {
      cachedPngResultsBytes -= estimatePngResultBytes(oldestResult);
    }
    cachedPngResults.delete(oldest);
  }
  return result;
}

// 【補足】キャッシュ容量管理用に結果のバイト数を概算する。default 節の `never` 型への代入は
// 網羅性チェック: 将来 kind が増えて case を書き忘れるとコンパイルエラーになる（TS の定番パターン）。
function estimateResultBytes(result: MermaidImageRenderResult): number {
  switch (result.kind) {
    case 'terminal-image':
      return (
        Buffer.byteLength(result.sequence, 'utf8') +
        (result.placeholder?.lines.reduce(
          (total, line) => total + Buffer.byteLength(line, 'utf8'),
          0,
        ) ?? 0)
      );
    case 'ansi':
      return result.lines.reduce(
        (total, line) => total + Buffer.byteLength(line, 'utf8'),
        0,
      );
    case 'unavailable':
      return Buffer.byteLength(result.reason, 'utf8');
    default: {
      const exhaustive: never = result;
      return exhaustive;
    }
  }
}

function estimatePngResultBytes(
  result: { ok: true; png: Buffer } | { ok: false; error: string },
): number {
  return result.ok ? result.png.byteLength : Buffer.byteLength(result.error);
}

// 【補足】Mermaid CLI の場所を探す。優先順: QWEN_CODE_MERMAID_MMD_CLI で指定された実行ファイル
// → PATH 上の mmdc → QWEN_CODE_MERMAID_ALLOW_NPX=1 かつ npx があれば NPX_MERMAID_CLI という目印文字列
// （実行時に npx でバージョン固定の @mermaid-js/mermaid-cli を取得・実行する）。
function findMmdc(env: NodeJS.ProcessEnv): string | null {
  const explicit = env['QWEN_CODE_MERMAID_MMD_CLI'];
  if (explicit && isExecutable(explicit)) return explicit;

  const mmdc = findExecutable('mmdc', env);
  if (mmdc) return mmdc;

  if (
    env['QWEN_CODE_MERMAID_ALLOW_NPX'] === '1' &&
    findExecutable('npx', env)
  ) {
    return NPX_MERMAID_CLI;
  }

  return null;
}

// 【補足】`which` 相当の実行ファイル探索。PATH の各ディレクトリ（Windows では PATHEXT の拡張子も
// 付けて）を候補にし、実行可能な最初のものを返す。
// 【補足】セキュリティ上の配慮: 既定ではカレントディレクトリの node_modules/.bin や、PATH 中の
// 任意の node_modules/.bin を候補から除外する。作業中のリポジトリに仕込まれた mmdc / chafa を
// 勝手に実行しないため。QWEN_CODE_MERMAID_ALLOW_LOCAL_RENDERERS=1 のときだけ許可し、最優先で探す。
// ./terminal-image-renderer.ts からも chafa の探索に使われる。
export function findExecutable(
  command: string,
  env: NodeJS.ProcessEnv,
): string | null {
  const candidates: string[] = [];
  const extensions =
    process.platform === 'win32'
      ? (env['PATHEXT'] ?? '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean)
      : [''];

  const addCandidates = (dir: string) => {
    for (const extension of extensions) {
      candidates.push(path.join(dir, `${command}${extension}`));
    }
  };

  const allowLocalRenderers =
    env['QWEN_CODE_MERMAID_ALLOW_LOCAL_RENDERERS'] === '1';
  const localRendererDir = normalizeExecutableDir(
    process.cwd(),
    'node_modules',
    '.bin',
  );

  if (allowLocalRenderers) {
    addCandidates(localRendererDir);
  }
  for (const dir of (env['PATH'] ?? '').split(path.delimiter).filter(Boolean)) {
    const normalizedDir = normalizeExecutableDir(dir);
    if (
      !allowLocalRenderers &&
      (normalizedDir === localRendererDir ||
        normalizedDir.endsWith(`${path.sep}node_modules${path.sep}.bin`))
    ) {
      continue;
    }
    addCandidates(dir);
  }

  return candidates.find(isExecutable) ?? null;
}

// 【補足】パスを絶対化し、シンボリックリンクを解決した実パスにする（除外判定をすり抜けられないように）。
// 存在しない場合は絶対化したパスのまま返す。
function normalizeExecutableDir(...segments: string[]): string {
  const dir = path.resolve(...segments);
  try {
    return fs.realpathSync.native(dir);
  } catch {
    return dir;
  }
}

function isExecutable(filePath: string): boolean {
  try {
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

// 【補足】mmdc で Mermaid ソースを PNG に変換する（同期版）。手順:
//   1. 一時ディレクトリ（qwen-mermaid-XXXX）に diagram.mmd を書き出す
//   2. mmdc -i 入力 -o 出力 -b transparent（背景透過）-w 描画幅 を実行（npx 経由なら先頭に -y とパッケージ名）
//   3. 終了コード・出力ファイルの有無・サイズ上限を確認して PNG を読み込む
//   4. finally で一時ディレクトリを必ず削除する
// 戻り値は { ok: true, png } / { ok: false, error } のユニオン（例外を投げずに結果で失敗を表す）。
function renderPngWithMmdc(
  source: string,
  mmdc: string,
  env: NodeJS.ProcessEnv,
): { ok: true; png: Buffer } | { ok: false; error: string } {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-mermaid-'));
  const inputPath = path.join(tempDir, 'diagram.mmd');
  const outputPath = path.join(tempDir, 'diagram.png');
  const renderWidth = getMermaidRenderWidth(env);

  try {
    fs.writeFileSync(inputPath, source, 'utf8');
    const mmdcArgs = [
      '-i',
      inputPath,
      '-o',
      outputPath,
      '-b',
      'transparent',
      '-w',
      String(renderWidth),
    ];
    const command =
      mmdc === NPX_MERMAID_CLI ? findExecutable('npx', env)! : mmdc;
    const args =
      mmdc === NPX_MERMAID_CLI
        ? ['-y', '@mermaid-js/mermaid-cli@11.12.0', ...mmdcArgs]
        : mmdcArgs;
    const result = spawnSync(command, args, {
      encoding: 'utf8',
      env: createRendererChildEnv(env),
      shell: shouldRunThroughShell(command),
      timeout: getMermaidRenderTimeout(env),
    });

    if (result.error) {
      return { ok: false, error: result.error.message };
    }
    if (result.status !== 0) {
      const stderr = result.stderr?.trim();
      return {
        ok: false,
        error: stderr || `Mermaid CLI exited with status ${result.status}.`,
      };
    }
    if (!fs.existsSync(outputPath)) {
      return { ok: false, error: 'Mermaid CLI did not write an output file.' };
    }
    const outputSize = fs.statSync(outputPath).size;
    if (outputSize > MAX_MERMAID_PNG_BYTES) {
      return {
        ok: false,
        error: `Mermaid CLI output exceeded ${MAX_MERMAID_PNG_BYTES} bytes.`,
      };
    }

    return { ok: true, png: fs.readFileSync(outputPath) };
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

// 【補足】renderPngWithMmdc の非同期版。子プロセスは runCommand()（出力サイズ制限・タイムアウト・
// AbortSignal による中断に対応）で起動する。ファイル操作も fs.promises を使いイベントループを止めない。
async function renderPngWithMmdcAsync(
  source: string,
  mmdc: string,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<{ ok: true; png: Buffer } | { ok: false; error: string }> {
  const tempDir = await fs.promises.mkdtemp(
    path.join(os.tmpdir(), 'qwen-mermaid-'),
  );
  const inputPath = path.join(tempDir, 'diagram.mmd');
  const outputPath = path.join(tempDir, 'diagram.png');
  const renderWidth = getMermaidRenderWidth(env);

  try {
    await fs.promises.writeFile(inputPath, source, 'utf8');
    const mmdcArgs = [
      '-i',
      inputPath,
      '-o',
      outputPath,
      '-b',
      'transparent',
      '-w',
      String(renderWidth),
    ];
    const command =
      mmdc === NPX_MERMAID_CLI ? findExecutable('npx', env)! : mmdc;
    const args =
      mmdc === NPX_MERMAID_CLI
        ? ['-y', '@mermaid-js/mermaid-cli@11.12.0', ...mmdcArgs]
        : mmdcArgs;
    const result = await runCommand(command, args, {
      env: createRendererChildEnv(env),
      shell: shouldRunThroughShell(command),
      timeout: getMermaidRenderTimeout(env),
      signal,
    });

    if (result.error) {
      return { ok: false, error: result.error };
    }
    if (result.status !== 0) {
      const stderr = result.stderr.trim();
      return {
        ok: false,
        error: stderr || `Mermaid CLI exited with status ${result.status}.`,
      };
    }

    let outputSize: number;
    try {
      outputSize = (await fs.promises.stat(outputPath)).size;
    } catch {
      return { ok: false, error: 'Mermaid CLI did not write an output file.' };
    }
    if (outputSize > MAX_MERMAID_PNG_BYTES) {
      return {
        ok: false,
        error: `Mermaid CLI output exceeded ${MAX_MERMAID_PNG_BYTES} bytes.`,
      };
    }

    return { ok: true, png: await fs.promises.readFile(outputPath) };
  } finally {
    await fs.promises.rm(tempDir, { recursive: true, force: true });
  }
}

// 【補足】Windows の .cmd / .bat は直接 spawn できない（Node.js の仕様）ため、シェル経由で起動する。
export function shouldRunThroughShell(command: string): boolean {
  return process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(command);
}

// 【補足】設定値の読み取り群。数値に変換できない・0 以下なら既定値を使い、範囲外は丸め込む
// （描画幅 320〜1800px、タイムアウト最大 60 秒、セル縦横比 0.2〜2）。
function getMermaidRenderWidth(env: NodeJS.ProcessEnv): number {
  const configuredWidth = Number(env['QWEN_CODE_MERMAID_RENDER_WIDTH']);
  if (Number.isFinite(configuredWidth) && configuredWidth > 0) {
    return Math.max(320, Math.min(1800, Math.round(configuredWidth)));
  }
  return DEFAULT_MERMAID_RENDER_WIDTH;
}

function getMermaidRenderTimeout(env: NodeJS.ProcessEnv): number {
  const configuredTimeout = Number(env['QWEN_CODE_MERMAID_RENDER_TIMEOUT_MS']);
  if (Number.isFinite(configuredTimeout) && configuredTimeout > 0) {
    return Math.min(Math.round(configuredTimeout), MAX_RENDER_TIMEOUT_MS);
  }
  return DEFAULT_RENDER_TIMEOUT_MS;
}

// 【補足】子プロセス用の環境変数を作る。process.env と引数 env をマージした上で、
// RENDERER_ENV_ALLOWLIST に含まれるキーだけを残す（秘密情報の漏えい防止）。
export function createRendererChildEnv(
  env: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const sourceEnv = { ...process.env, ...env };
  const childEnv: NodeJS.ProcessEnv = {};

  for (const key of RENDERER_ENV_ALLOWLIST) {
    const value = sourceEnv[key];
    if (value !== undefined) {
      childEnv[key] = value;
    }
  }

  return childEnv;
}

// 【補足】端末の 1 セルの「幅 / 高さ」比。一般的な等幅フォントのセルは縦長なので既定 0.5。
// 画像の縦横比を行数に換算する fitImageToTerminal() で使う。
function getMermaidCellAspectRatio(env: NodeJS.ProcessEnv): number {
  const configuredAspectRatio = Number(
    env['QWEN_CODE_MERMAID_CELL_ASPECT_RATIO'],
  );
  if (Number.isFinite(configuredAspectRatio) && configuredAspectRatio > 0) {
    return Math.max(0.2, Math.min(configuredAspectRatio, 2));
  }
  return 0.5;
}

// 【補足】画像プロトコルが無い端末向けに、chafa で PNG をブロック文字（▀▄ 等）＋ANSI カラーの
// テキストに変換する（同期版）。--size=幅x行数 で端末のセル数に合わせ、アニメーションは無効化。
function renderPngWithChafa(
  png: Buffer,
  widthCells: number,
  rows: number,
  chafa: string,
  env: NodeJS.ProcessEnv,
): { ok: true; output: string } | { ok: false; error: string } {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-mermaid-'));
  const imagePath = path.join(tempDir, 'diagram.png');

  try {
    fs.writeFileSync(imagePath, png);
    const result = spawnSync(
      chafa,
      [
        '--animate=off',
        '--format=symbols',
        '--symbols=block',
        `--size=${widthCells}x${rows}`,
        imagePath,
      ],
      {
        encoding: 'utf8',
        env: createRendererChildEnv(env),
        shell: shouldRunThroughShell(chafa),
        timeout: getMermaidRenderTimeout(env),
      },
    );

    if (result.error) {
      return { ok: false, error: result.error.message };
    }
    if (result.status !== 0) {
      return {
        ok: false,
        error:
          result.stderr?.trim() || `chafa exited with status ${result.status}.`,
      };
    }

    return { ok: true, output: result.stdout };
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

// 【補足】renderPngWithChafa の非同期版（runCommand 経由で中断・タイムアウトに対応）。
async function renderPngWithChafaAsync(
  png: Buffer,
  widthCells: number,
  rows: number,
  chafa: string,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<{ ok: true; output: string } | { ok: false; error: string }> {
  const tempDir = await fs.promises.mkdtemp(
    path.join(os.tmpdir(), 'qwen-mermaid-'),
  );
  const imagePath = path.join(tempDir, 'diagram.png');

  try {
    await fs.promises.writeFile(imagePath, png);
    const result = await runCommand(
      chafa,
      [
        '--animate=off',
        '--format=symbols',
        '--symbols=block',
        `--size=${widthCells}x${rows}`,
        imagePath,
      ],
      {
        env: createRendererChildEnv(env),
        shell: shouldRunThroughShell(chafa),
        timeout: getMermaidRenderTimeout(env),
        signal,
      },
    );

    if (result.error) {
      return { ok: false, error: result.error };
    }
    if (result.status !== 0) {
      return {
        ok: false,
        error:
          result.stderr.trim() || `chafa exited with status ${result.status}.`,
      };
    }

    return { ok: true, output: result.stdout };
  } finally {
    await fs.promises.rm(tempDir, { recursive: true, force: true });
  }
}

// 【補足】runCommand の結果。status は終了コード（中断・タイムアウト・起動失敗時は null）、
// error はその際の理由。BoundedRendererOutput は上限付きで溜めた出力と、切り詰めが起きたかのフラグ。
interface CommandResult {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: string;
}

interface BoundedRendererOutput {
  text: string;
  truncated: boolean;
}

// 【補足】子プロセスを非同期に実行し、結果を Promise で返す（reject はせず必ず resolve する）。
// 終了のきっかけは 4 通りで、最初に起きたものだけが finish() で採用される（settled フラグで二重 resolve を防止）:
//   - close: 正常終了（終了コード付き）
//   - error: 起動失敗など
//   - タイムアウト: SIGTERM を送り、1 秒後に SIGKILL も送る（killTimer。既に終了していれば実質何も起きない）
//   - AbortSignal の abort: タイムアウトと同様に終了させて 'Command cancelled.'
//     （起動前から中断済みなら子プロセスを起動せずに即座に返す）
// stdout / stderr は MAX_RENDERER_OUTPUT_CHARS までしか溜めない（暴走した出力でメモリを食わないため）。
// 【補足】killTimer.unref() は、このタイマーだけが残っていても Node.js プロセスの終了を妨げないようにする指定。
function runCommand(
  command: string,
  args: string[],
  options: {
    env: NodeJS.ProcessEnv;
    shell?: boolean;
    timeout: number;
    signal?: AbortSignal;
  },
): Promise<CommandResult> {
  return new Promise((resolve) => {
    if (options.signal?.aborted) {
      resolve({
        status: null,
        stdout: '',
        stderr: '',
        error: 'Command cancelled.',
      });
      return;
    }

    const child = spawn(command, args, {
      env: options.env,
      shell: options.shell,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout: BoundedRendererOutput = { text: '', truncated: false };
    let stderr: BoundedRendererOutput = { text: '', truncated: false };
    let settled = false;
    let killTimer: NodeJS.Timeout | undefined;
    let terminationRequested = false;
    const finish = (result: CommandResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (!terminationRequested && killTimer) clearTimeout(killTimer);
      options.signal?.removeEventListener('abort', handleAbort);
      resolve(result);
    };
    const terminateChild = () => {
      terminationRequested = true;
      child.kill('SIGTERM');
      killTimer = setTimeout(() => {
        child.kill('SIGKILL');
      }, 1000);
      killTimer.unref?.();
    };
    const handleAbort = () => {
      terminateChild();
      finish({
        status: null,
        stdout: finalizeBoundedRendererOutput(stdout),
        stderr: finalizeBoundedRendererOutput(stderr),
        error: 'Command cancelled.',
      });
    };
    const timer = setTimeout(() => {
      terminateChild();
      finish({
        status: null,
        stdout: finalizeBoundedRendererOutput(stdout),
        stderr: finalizeBoundedRendererOutput(stderr),
        error: `Command timed out after ${options.timeout}ms.`,
      });
    }, options.timeout);
    options.signal?.addEventListener('abort', handleAbort, { once: true });

    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      stdout = appendBoundedRendererOutput(stdout, chunk);
    });
    child.stderr?.on('data', (chunk: string) => {
      stderr = appendBoundedRendererOutput(stderr, chunk);
    });
    child.on('error', (error) => {
      finish({
        status: null,
        stdout: finalizeBoundedRendererOutput(stdout),
        stderr: finalizeBoundedRendererOutput(stderr),
        error: error.message,
      });
    });
    child.on('close', (status) => {
      finish({
        status,
        stdout: finalizeBoundedRendererOutput(stdout),
        stderr: finalizeBoundedRendererOutput(stderr),
      });
    });
  });
}

// 【補足】出力チャンクを追記する。上限を超えた時点で末尾に切り詰めマーカーを付けて truncated にし、
// 以降のチャンクは捨てる。finalizeBoundedRendererOutput は結果を返す直前に、マーカーが確実に
// 末尾に付いた形へ整える。
function appendBoundedRendererOutput(
  current: BoundedRendererOutput,
  chunk: string,
): BoundedRendererOutput {
  if (current.truncated) {
    return current;
  }

  const next = current.text + chunk;
  if (next.length <= MAX_RENDERER_OUTPUT_CHARS) {
    return { text: next, truncated: false };
  }

  return {
    text:
      next.slice(
        0,
        MAX_RENDERER_OUTPUT_CHARS - OUTPUT_TRUNCATION_MARKER.length,
      ) + OUTPUT_TRUNCATION_MARKER,
    truncated: true,
  };
}

function finalizeBoundedRendererOutput(output: BoundedRendererOutput): string {
  if (!output.truncated || output.text.endsWith(OUTPUT_TRUNCATION_MARKER)) {
    return output.text;
  }

  return (
    output.text.slice(
      0,
      MAX_RENDERER_OUTPUT_CHARS - OUTPUT_TRUNCATION_MARKER.length,
    ) + OUTPUT_TRUNCATION_MARKER
  );
}

// 【補足】PNG のピクセルサイズを端末の表示セル数に換算する。
//   - 幅: 使える幅を 16〜120 列に制限
//   - 行数: 画像の縦横比 × 幅 × セル縦横比 で自然な行数を求め、4 行〜上限（使える高さ、未指定なら 32。最大 60）に収める
// 例: 1280x640 の画像を 80 列で表示 → 0.5 × 80 × 0.5 = 20 行。
function fitImageToTerminal(
  size: PngSize,
  contentWidth: number,
  availableTerminalHeight: number | undefined,
  env: NodeJS.ProcessEnv = process.env,
): { widthCells: number; rows: number } {
  const widthCells = Math.max(16, Math.min(contentWidth, 120));
  const naturalRows = Math.ceil(
    (size.height / size.width) * widthCells * getMermaidCellAspectRatio(env),
  );
  const maxRows = Math.max(4, Math.min(availableTerminalHeight ?? 32, 60));

  return {
    widthCells,
    rows: Math.max(4, Math.min(naturalRows, maxRows)),
  };
}
