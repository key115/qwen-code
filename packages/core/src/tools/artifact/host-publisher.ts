/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ユーザーが設定したアップロードコマンド（例: aws s3 cp …）を
// 子プロセスとして実行してアーティファクトを公開する「host」バックエンド（ArtifactPublisher 実装）。
// 設定値は settings の artifact.host.*（ArtifactHostConfig）。create-publisher.ts から生成される。
// セキュリティ上の要点: コマンド文字列は自前でトークン分割し、シェルを介さない execFile で実行するため、
// {file}/{key} に埋め込まれる値がシェルのメタ文字としてコマンド注入（command injection）に使われない。
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  ArtifactHostConfig,
  ArtifactPublisher,
  PublishArtifactInput,
  PublishedArtifact,
} from './publisher.js';

// 【補足】コールバック形式の execFile を Promise を返す関数に変換（promisify）して await 可能にする。
const execFileAsync = promisify(execFile);

/** Runs the upload command. Injectable so tests don't spawn processes. （アップロードコマンドを実行する。テストで実プロセスを起動しないよう差し替え可能） */
export type RunCommand = (
  command: string,
  args: string[],
  signal?: AbortSignal,
) => Promise<void>;

// 【補足】既定の実行関数。signal が中断されると子プロセスは kill される。
// maxBuffer は標準出力/標準エラーの蓄積上限（10 MiB）で、超えるとエラーになる。
// 終了コードが 0 以外なら execFile が reject するので、アップロード失敗は例外として上に伝わる。
const defaultRunCommand: RunCommand = async (command, args, signal) => {
  await execFileAsync(command, args, { signal, maxBuffer: 10 * 1024 * 1024 });
};

/**
 * Splits a command string into argv, honoring single/double quotes. The result
 * is executed with `execFile` (no shell), so placeholder values cannot inject
 * extra commands. Throws on an unterminated quote.
 *
 * 日本語
 * コマンド文字列を、シングル/ダブルクォートを考慮して argv（引数配列）に分割する。結果は
 * `execFile`（シェルなし）で実行されるので、プレースホルダーの値が追加のコマンドを注入することはない。
 * 閉じられていないクォートがあれば例外を投げる。
 *
 * 【補足】簡易的な字句解析器: クォート内の空白は区切りにならず、クォート文字自体は取り除かれる。
 * `started` フラグにより '' や "" のような空引数も 1 トークンとして保持される。
 * バックスラッシュによるエスケープには対応していない。
 * 例: `aws s3 cp {file} "s3://b/{key}"` → ['aws','s3','cp','{file}','s3://b/{key}']
 */
export function tokenizeCommand(command: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let started = false;
  let quote: '"' | "'" | undefined;

  for (const ch of command) {
    if (quote) {
      if (ch === quote) quote = undefined;
      else current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      started = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (started) {
        tokens.push(current);
        current = '';
        started = false;
      }
      continue;
    }
    current += ch;
    started = true;
  }
  if (quote) throw new Error('Unterminated quote in uploadCommand.');
  if (started) tokens.push(current);
  return tokens;
}

// 【補足】トークン中の {file} と {key} をすべて置換する（split/join は全置換のイディオム）。
// トークン分割の「後」に置換するので、値に空白が含まれても 1 引数のまま保たれる。
function substitute(token: string, file: string, key: string): string {
  return token.split('{file}').join(file).split('{key}').join(key);
}

function substituteKey(token: string, key: string): string {
  return token.split('{key}').join(key);
}

// 【補足】キー接頭辞を正規化・検証する。未指定なら 'artifacts'、前後の '/' を除去し、
// URL 上で特別な意味を持つ #, ?, % や空白を含む場合は拒否する（返す URL と実際の保存先がずれるのを防ぐ）。
function normalizeKeyPrefix(raw: string | undefined): string {
  const prefix = (raw || 'artifacts').replace(/^\/+|\/+$/g, '');
  if (!prefix) {
    throw new Error(
      'artifact.host.keyPrefix must not be empty or "/" after stripping slashes.',
    );
  }
  if (/[#?%\s]/.test(prefix)) {
    throw new Error(
      'artifact.host.keyPrefix must not contain #, ?, %, or whitespace.',
    );
  }
  return prefix;
}

/**
 * Option C: uploads the artifact via a user-configured command and returns the
 * shareable URL. The remote key is `{prefix}/{id}/index.html` (id = source path
 * hash), so it is deterministic — re-publishing overwrites the same key and the
 * URL stays stable.
 *
 * 日本語
 * 方式 C: ユーザー設定のコマンドでアーティファクトをアップロードし、共有用 URL を返す。
 * リモートキーは `{prefix}/{id}/index.html`（id は元ファイルパスのハッシュ）で決定的なので、
 * 再公開すると同じキーが上書きされ、URL も変わらない。
 */
export class HostPublisher implements ArtifactPublisher {
  readonly kind = 'host';

  constructor(
    private readonly config: ArtifactHostConfig,
    private readonly run: RunCommand = defaultRunCommand,
  ) {}

  // 【補足】処理手順:
  //   1. uploadCommand / urlTemplate の存在とプレースホルダー（{file}, {key}）を検証
  //      （どれかが欠けると「アップロード先」と「返す URL」が一致しなくなるため、早期にエラー）
  //   2. 一時ディレクトリ（mkdtemp）に index.html を書き出す
  //   3. コマンドをトークン分割 → プレースホルダー置換 → execFile で実行
  //   4. finally で一時ディレクトリを必ず削除（失敗・中断時も）
  //   5. urlTemplate の {key} を置換した URL を返す（filePath は返さない）
  async publish(
    input: PublishArtifactInput,
    signal?: AbortSignal,
  ): Promise<PublishedArtifact> {
    const uploadCommand = this.config.uploadCommand?.trim();
    const urlTemplate = this.config.urlTemplate?.trim();
    if (!uploadCommand) {
      throw new Error(
        'artifact.host.uploadCommand is not configured (set it to e.g. "aws s3 cp {file} s3://bucket/{key}").',
      );
    }
    if (!urlTemplate) {
      throw new Error(
        'artifact.host.urlTemplate is not configured (set it to e.g. "https://bucket.example.com/{key}").',
      );
    }
    if (!uploadCommand.includes('{file}')) {
      throw new Error(
        'artifact.host.uploadCommand must include the {file} placeholder (the local HTML path to upload).',
      );
    }
    if (!uploadCommand.includes('{key}')) {
      throw new Error(
        'artifact.host.uploadCommand must include the {key} placeholder so the upload destination matches the returned URL.',
      );
    }
    if (!urlTemplate.includes('{key}')) {
      throw new Error(
        'artifact.host.urlTemplate must include the {key} placeholder (the remote object key).',
      );
    }
    if (urlTemplate.includes('{file}')) {
      throw new Error(
        'artifact.host.urlTemplate must not include {file}; only {key} is supported.',
      );
    }

    const prefix = normalizeKeyPrefix(this.config.keyPrefix);
    const key = `${prefix}/${input.id}/index.html`;
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-art-'));
    const file = path.join(dir, 'index.html');
    await fs.writeFile(file, input.html, 'utf8');

    try {
      const argv = tokenizeCommand(uploadCommand).map((t) =>
        substitute(t, file, key),
      );
      const [command, ...args] = argv;
      if (!command) {
        throw new Error('artifact.host.uploadCommand is empty.');
      }
      await this.run(command, args, signal);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }

    return { id: input.id, url: substituteKey(urlTemplate, key) };
  }
}
