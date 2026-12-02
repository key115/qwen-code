/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 音声文字起こしの精度を上げるための「キーターム（専門用語ヒント）」一覧を作る。
// 組み込みの GLOBAL_KEYTERMS に、ユーザーが用意したキーターム・ファイルの内容を合わせ、
// 重複除去と件数・バイト数の上限適用を行って返す。
// 呼び出し元: services/voice-transcriber.ts の buildVoiceKeyterms(settings) 呼び出し。
// ユーザーファイル読み込みは信頼済みワークスペースに限定し、シンボリックリンクやハードリンク、
// ワークスペース外への脱出、読み込み中のファイル差し替え（TOCTOU）を防ぐ多重チェックを行う。
import * as fs from 'node:fs';
import * as path from 'node:path';
import { isSubpath } from '@qwen-code/qwen-code-core';
import type { LoadedSettings } from '../config/settings.js';
import { resolvePath } from '../utils/resolvePath.js';

// Static vocabulary-biasing hints sent to the transcription provider to improve
// accuracy on domain-specific terms a generic STT model tends to mangle. Sent as
// a leading system message (batch) or `corpus_text` (realtime) — not the OpenAI
// `prompt` field. No project/branch/recent-file metadata is auto-collected; the
// only project-local input is a user-curated keyterms file, read only in a
// trusted workspace (see readUserKeyterms). Mirrors Claude Code's voice keyterms
// feature.
//
// 日本語
// 文字起こしプロバイダーへ送る静的な語彙バイアス（vocabulary biasing）用のヒント。汎用の
// 音声認識（STT: Speech-to-Text）モデルが崩しがちなドメイン固有用語の認識精度を上げる。
// 先頭の system メッセージ（バッチ方式）または `corpus_text`（リアルタイム方式）として送り、
// OpenAI の `prompt` フィールドは使わない。プロジェクト・ブランチ・最近のファイルといった
// メタデータは自動収集しない。プロジェクト固有の入力は、ユーザーが自分で用意したキーターム・
// ファイルだけで、それも信頼済みワークスペースでのみ読み込む（readUserKeyterms を参照）。
// Claude Code の voice keyterms 機能に倣ったもの。
const GLOBAL_KEYTERMS = [
  'Qwen',
  'MCP',
  'grep',
  'regex',
  'localhost',
  'codebase',
  'TypeScript',
  'JavaScript',
  'JSON',
  'YAML',
  'OAuth',
  'webhook',
  'gRPC',
  'dotfiles',
  'subagent',
  'worktree',
  'stdout',
  'stderr',
  'async',
  'await',
  'API',
  'CLI',
  'npm',
  'pnpm',
  'commit',
  'rebase',
  'refactor',
  'endpoint',
  'middleware',
  'schema',
  'tokenizer',
];

// 【補足】上限値: 既定ファイル名は <workspace>/.qwen/voice-keyterms.txt。
// MAX_KEYTERMS = 送る語の最大件数、MAX_KEYTERMS_BYTES = 改行区切りで連結したときの最大バイト数、
// MAX_KEYTERMS_FILE_BYTES = 読み込むファイルの最大サイズ（64 KiB）。巨大なファイルや
// プロンプト肥大化を防ぐためのもの。
const DEFAULT_KEYTERMS_FILENAME = 'voice-keyterms.txt';
const MAX_KEYTERMS = 200;
const MAX_KEYTERMS_BYTES = 2000;
const MAX_KEYTERMS_FILE_BYTES = 64 * 1024;

// 【補足】公開エントリポイント。組み込み語 → ユーザー語の順に連結するので、重複除去と上限適用では
// 組み込み語が優先して残る。settings 未指定時は組み込み語のみ。
export function buildVoiceKeyterms(settings?: LoadedSettings): string[] {
  const userTerms = settings ? readUserKeyterms(settings) : [];
  return capKeyterms(dedupeKeyterms([...GLOBAL_KEYTERMS, ...userTerms]));
}

// 【補足】大文字小文字を区別せずに重複を除去する（最初に出現した表記を残す）。
function dedupeKeyterms(terms: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const term of terms) {
    const key = term.toLowerCase();
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    out.push(term);
  }
  return out;
}

// 【補足】件数上限に達したら打ち切り。バイト数上限を超える語は break せず continue でスキップし、
// 後続のより短い語は入る余地があれば採用する。区切り文字 1 バイト分（2 語目以降）も加算している。
function capKeyterms(terms: string[]): string[] {
  const out: string[] = [];
  let bytes = 0;
  for (const term of terms) {
    if (out.length >= MAX_KEYTERMS) {
      break;
    }
    const next =
      bytes + Buffer.byteLength(term, 'utf8') + (out.length > 0 ? 1 : 0);
    if (next > MAX_KEYTERMS_BYTES) {
      continue;
    }
    out.push(term);
    bytes = next;
  }
  return out;
}

// 【補足】ユーザー定義のキータームを読み込む。未信頼ワークスペースでは空配列（悪意あるリポジトリの
// ファイル内容を外部 API へ送らないため）。候補ファイル（system → user の設定順、または既定ファイル）
// を順に試し、空でない結果が得られた最初のファイルを採用する。
function readUserKeyterms(settings: LoadedSettings): string[] {
  if (!settings.isTrusted) {
    return [];
  }
  for (const resolved of resolveKeytermsFiles(settings)) {
    try {
      const file = canonicalizeKeytermsFile(resolved);
      if (!file) {
        continue;
      }
      const content = readRegularFileNoFollow(file);
      if (content === undefined) {
        continue;
      }
      const parsed = parseKeyterms(content);
      if (parsed.length > 0) {
        return parsed;
      }
    } catch {
      // Try the next configured scope, if any.
      // 次に設定されたスコープがあれば、それを試す。
    }
  }
  return [];
}

// 【補足】パス解決済みの候補ファイル。mustBeInWorkspace = true ならワークスペース配下であることを要求する。
interface ResolvedKeytermsFile {
  filePath: string;
  workspaceRoot: string;
  mustBeInWorkspace: boolean;
}

interface KeytermsFileSetting {
  path: string;
  scope: 'system' | 'user';
}

// 【補足】lstat で検証済みのファイル。stat は後で open 後の fstat と比較し、差し替えを検出するのに使う。
interface ValidatedKeytermsFile {
  filePath: string;
  stat: fs.Stats;
}

// 【補足】候補ファイルのパスを決める。settings.workspace.path は <root>/.qwen/settings.json なので、
// dirname 2 回でワークスペースルートを求めている。
// - system/user スコープの general.voice.keytermsFile が設定されていればそれを使う（相対パスはルート基準）。
//   system スコープ、または相対パスの場合はワークスペース内に限定する。
// - 未設定なら <root>/.qwen/voice-keyterms.txt を既定とする。
// 【補足】ワークスペース設定（.qwen/settings.json）からの keytermsFile は意図的に読まない
// （readKeytermsFileSettings 参照）。リポジトリ側から任意パスのファイルを読ませないため【推測】。
function resolveKeytermsFiles(
  settings: LoadedSettings,
): ResolvedKeytermsFile[] {
  const workspacePath = settings.workspace?.path;
  if (!workspacePath) {
    return [];
  }
  const qwenDir = path.dirname(workspacePath);
  const workspaceRoot = path.dirname(qwenDir);
  const configured = readKeytermsFileSettings(settings);
  if (configured.length > 0) {
    return configured.map(({ path: configuredPath, scope }) => {
      const expanded = resolvePath(configuredPath);
      const isAbsolute = path.isAbsolute(expanded);
      return {
        filePath: isAbsolute ? expanded : path.resolve(workspaceRoot, expanded),
        workspaceRoot,
        mustBeInWorkspace: scope === 'system' || !isAbsolute,
      };
    });
  }
  return [
    {
      filePath: path.join(qwenDir, DEFAULT_KEYTERMS_FILENAME),
      workspaceRoot,
      mustBeInWorkspace: true,
    },
  ];
}

// 【補足】ファイルの事前検証と正規化（canonicalize）。lstat（リンクを辿らない stat）で
// シンボリックリンク・通常ファイル以外・ハードリンク（nlink > 1）・サイズ超過を拒否し、
// realpath で実パスに変換したうえで、必要ならワークスペースルート配下にあるか isSubpath で確認する。
function canonicalizeKeytermsFile({
  filePath,
  workspaceRoot,
  mustBeInWorkspace,
}: ResolvedKeytermsFile): ValidatedKeytermsFile | undefined {
  const stat = fs.lstatSync(filePath, { throwIfNoEntry: false });
  if (
    !stat ||
    stat.isSymbolicLink() ||
    !stat.isFile() ||
    stat.nlink > 1 ||
    stat.size > MAX_KEYTERMS_FILE_BYTES
  ) {
    return undefined;
  }
  const realFilePath = fs.realpathSync(filePath);
  if (mustBeInWorkspace) {
    const realWorkspaceRoot = fs.realpathSync(workspaceRoot);
    if (!isSubpath(realWorkspaceRoot, realFilePath)) {
      return undefined;
    }
  }
  return { filePath: realFilePath, stat };
}

// 【補足】検証済みファイルを安全に読む。
// 1. O_NOFOLLOW（リンクなら open 失敗）と O_NONBLOCK（FIFO 等で読み込みがブロックしない）付きで open。
//    定数が存在しない OS（Windows など）では付けない。
// 2. open したファイル記述子（fd）の fstat を事前の lstat 結果と比較し、デバイス・inode・更新時刻等が
//    一致しなければ拒否する（チェックと使用の間の差し替え = TOCTOU 競合への対策）。
// 3. 読み込んだ内容のバイト数も再確認する。fd は finally で必ず閉じる（Java の try-finally と同じ）。
function readRegularFileNoFollow({
  filePath,
  stat: expectedStat,
}: ValidatedKeytermsFile): string | undefined {
  let fd: number | undefined;
  try {
    let flags = fs.constants.O_RDONLY;
    if (typeof fs.constants.O_NOFOLLOW === 'number') {
      flags |= fs.constants.O_NOFOLLOW;
    }
    if (typeof fs.constants.O_NONBLOCK === 'number') {
      flags |= fs.constants.O_NONBLOCK;
    }
    fd = fs.openSync(filePath, flags);
    const stat = fs.fstatSync(fd);
    if (
      stat.dev !== expectedStat.dev ||
      stat.ino !== expectedStat.ino ||
      stat.mode !== expectedStat.mode ||
      stat.size !== expectedStat.size ||
      stat.mtimeMs !== expectedStat.mtimeMs ||
      stat.ctimeMs !== expectedStat.ctimeMs ||
      !stat.isFile() ||
      stat.nlink > 1 ||
      stat.size > MAX_KEYTERMS_FILE_BYTES
    ) {
      return undefined;
    }
    const content = fs.readFileSync(fd, 'utf-8');
    if (Buffer.byteLength(content, 'utf8') > MAX_KEYTERMS_FILE_BYTES) {
      return undefined;
    }
    return content;
  } finally {
    if (fd !== undefined) {
      fs.closeSync(fd);
    }
  }
}

// 【補足】1 行 1 語のテキストを解析する。CRLF/LF 両対応、`#` で始まる行はコメントとして除去、空行は無視。
function parseKeyterms(content: string): string[] {
  return content
    .split(/\r?\n/)
    .map((line) => line.replace(/^\s*#.*$/, '').trim())
    .filter((line) => line.length > 0);
}

// 【補足】system → user の順でキーターム・ファイル設定を集める（ワークスペーススコープは対象外）。
function readKeytermsFileSettings(
  settings: LoadedSettings,
): KeytermsFileSetting[] {
  const out: KeytermsFileSetting[] = [];
  const system = readKeytermsFileSettingFromScope(settings.system?.settings);
  if (system) {
    out.push({ path: system, scope: 'system' });
  }
  const user = readKeytermsFileSettingFromScope(settings.user?.settings);
  if (user) {
    out.push({ path: user, scope: 'user' });
  }
  return out;
}

function readKeytermsFileSettingFromScope(
  settings: { general?: { voice?: { keytermsFile?: unknown } } } | undefined,
): string | undefined {
  const value = settings?.general?.voice?.keytermsFile;
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}
