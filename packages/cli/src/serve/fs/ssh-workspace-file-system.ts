/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: SSH 接続先のリモートディレクトリをワークスペースとして扱う場合の
// WorkspaceFileSystemFactory 実装。ローカル版（workspace-file-system.ts）と同じインターフェースを持ち、
// 各操作を core の SshWorkspaceClient（packages/core/src/services/ssh-workspace.ts）経由で
// リモートへ依頼する。監査（audit.ts）と信頼ゲート・サイズ上限（policy.ts）はローカル版と共通。
// - 呼び出し元: packages/cli/src/serve/server/fs-factory.ts の resolveBridgeFsFactory()。
//   ワークスペースのディレクトリに SSH ワークスペース設定がある（readSshWorkspace が値を返す）場合に、
//   ローカル版の代わりにこちらを生成する。
// - パスの扱い: クライアントにはローカルの cwd 配下のパス（localPath）として見せ、リモートへは
//   connection.directory 配下の POSIX パス（remotePath）に変換して送る。
// - ローカル版との違い: テキストカーソルは未対応、UTF-8 書き込みのみ、ファイル全体を読んでから
//   行の窓を切り出す（リモート側で走査量を制限できないため MAX_TEXT_SCAN_BYTES 超は拒否）。

import path from 'node:path';
import type { BridgeEvent } from '@qwen-code/acp-bridge/eventBus';
import {
  SshWorkspaceClient,
  SshWorkspaceError,
  type SshWorkspace,
} from '@qwen-code/qwen-code-core/services/ssh-workspace.js';
import { FsError } from './errors.js';
import { createAuditPublisher } from './audit.js';
import {
  MAX_READ_BYTES,
  MAX_TEXT_SCAN_BYTES,
  enforceWriteSize,
  assertTrustedForIntent,
} from './policy.js';
import type { Intent, ResolvedPath } from './paths.js';
import type {
  ContentHash,
  FsEntry,
  FsStat,
  ReadMeta,
  WorkspaceFileSystem,
  WorkspaceFileSystemFactory,
  WriteTextAtomicOutcome,
  WriteTextAtomicOptions,
  WriteMode,
} from './workspace-file-system.js';

// 【補足】リモートの 'read' 操作の応答形（ファイル全文、内容ハッシュ、バイト数）。
interface RemoteRead {
  content: string;
  hash: ContentHash;
  sizeBytes: number;
}

// 【補足】SSH ワークスペース用ファクトリーを生成する。
// - cwd: ローカル側でワークスペースとして見せるディレクトリ（監査の相対パス計算にも使う）
// - connection: SSH 接続先（ホスト、リモートディレクトリなど）
// - trusted: ワークスペースが信頼済みか（false なら書き込み系を拒否）
// - generationGuard: ワークスペースが閉じられた（世代が変わった）後の操作を拒否するためのガード
// - emit: 監査イベントの発行先
export function createSshWorkspaceFileSystemFactory(options: {
  cwd: string;
  connection: SshWorkspace;
  trusted: boolean;
  customIgnoreFiles?: readonly string[];
  generationGuard?: { assertOpen(): void };
  emit: (event: BridgeEvent) => void;
}): WorkspaceFileSystemFactory {
  const audit = createAuditPublisher({
    emit: options.emit,
    boundWorkspace: options.cwd,
  });
  const assertOpen = () => options.generationGuard?.assertOpen();
  const assertCanWrite = () => {
    assertOpen();
    assertTrustedForIntent(options.trusted, 'write');
  };
  // 【補足】入力パスをリモートの絶対 POSIX パスに変換し、リモートワークスペース外なら拒否する。
  // 1. NUL 文字を含むパスは拒否（C 文字列の終端を悪用した切り詰め攻撃の防止）
  // 2. ローカルの cwd 配下の絶対パスなら、cwd からの相対部分をリモートディレクトリに付け替える
  // 3. それ以外はリモートディレクトリ基準で解決し、`..` で外へ出るものを拒否
  // 【注意】ここでの包含チェックは文字列上のもので、リモート側のシンボリックリンク脱出の検出は
  // リモート側（SshWorkspaceError の symlink_escape）に委ねている【推測】。
  const remotePath = (input: string): string => {
    if (input.includes('\0'))
      throw new FsError('path_outside_workspace', 'Invalid path.');
    const localRelative = path.relative(options.cwd, input);
    if (
      path.isAbsolute(input) &&
      localRelative !== '..' &&
      !localRelative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(localRelative)
    ) {
      return path.posix.join(
        options.connection.directory,
        ...localRelative.split(path.sep),
      );
    }
    const resolved = path.posix.resolve(options.connection.directory, input);
    const relative = path.posix.relative(
      options.connection.directory,
      resolved,
    );
    if (
      relative === '..' ||
      relative.startsWith('../') ||
      path.posix.isAbsolute(relative)
    ) {
      throw new FsError(
        'path_outside_workspace',
        'Path is outside the SSH workspace.',
      );
    }
    return resolved;
  };
  // 【補足】remotePath の逆変換。リモートのパスを、ローカルの cwd 配下に見えるパスとして返す
  // （クライアントや監査ログにはローカル形式のパスを見せるため）。
  const localPath = (input: string): ResolvedPath =>
    path.join(
      options.cwd,
      ...path.posix
        .relative(options.connection.directory, remotePath(input))
        .split('/'),
    ) as ResolvedPath;
  return {
    sshWorkspace: options.connection,
    assertCanWrite,
    // 【補足】リクエストごとに監査コンテキスト（ctx）を結び付けた WorkspaceFileSystem を返す。
    forRequest(ctx) {
      // 【補足】リモート操作の共通ラッパー。
      // 1. 操作ごとに SshWorkspaceClient を生成し、finally で必ず dispose（接続資源の解放）
      // 2. 操作名から intent を決め、ワークスペースが開いているか・信頼ゲートを確認
      // 3. 30 秒のタイムアウト付き（AbortSignal.timeout）でリモートに依頼
      // 4. 成功したら再度オープン確認の上で fs.access を監査記録
      // 5. 失敗時、SshWorkspaceError のコードをローカルの FsError の種類に対応付け直して送出
      //    （fs.denied の監査記録は後述の withAudit が行う）
      const request = async <T>(
        operation: string,
        params: Record<string, unknown>,
      ): Promise<T> => {
        const client = new SshWorkspaceClient(
          options.connection,
          options.customIgnoreFiles,
        );
        const started = Date.now();
        const input =
          typeof params['path'] === 'string'
            ? params['path']
            : options.connection.directory;
        const intent: Intent =
          operation === 'write' || operation === 'mkdir'
            ? 'write'
            : operation === 'list'
              ? 'list'
              : operation === 'glob'
                ? 'glob'
                : operation === 'stat'
                  ? 'stat'
                  : 'read';
        try {
          assertOpen();
          assertTrustedForIntent(options.trusted, intent);
          const result = await client.request<T>(
            operation,
            params,
            AbortSignal.timeout(30_000),
          );
          assertOpen();
          audit.recordAccess(ctx, {
            intent,
            operation,
            absolute: localPath(input),
            durationMs: Date.now() - started,
          });
          return result;
        } catch (error) {
          let failure = error;
          if (error instanceof SshWorkspaceError) {
            switch (error.code) {
              case 'path_outside_workspace':
              case 'symlink_escape':
              case 'path_not_found':
              case 'binary_file':
              case 'file_too_large':
              case 'hash_mismatch':
              case 'file_already_exists':
              case 'permission_denied':
                failure = new FsError(error.code, error.message);
                break;
              case 'too_large':
                failure = new FsError('file_too_large', error.message);
                break;
              case 'invalid_argument':
              case 'unsupported_pattern':
                failure = new FsError('parse_error', error.message);
                break;
              case 'unsupported_encoding':
              case 'unsupported_file':
              case 'not_file':
              case 'not_directory':
              case 'unsupported_ignore':
              case 'unsupported_operation':
                failure = new FsError('parse_error', error.message, {
                  status: 422,
                });
                break;
              default:
                failure = new FsError('io_error', error.message);
            }
          }
          throw failure;
        } finally {
          client.dispose();
        }
      };
      // 【補足】読み取り結果から ReadMeta（BOM の有無、改行コード CRLF/LF、サイズ、ハッシュ）を作る。
      // エンコーディングは常に UTF-8 として扱う。
      const metadata = (read: RemoteRead): ReadMeta => ({
        encoding: 'utf-8',
        bom: read.content.startsWith('\ufeff'),
        lineEnding: read.content.includes('\r\n') ? 'crlf' : 'lf',
        sizeBytes: read.sizeBytes,
        hash: read.hash,
      });
      // 【補足】書き込む前にテキストを整形する。
      // - UTF-8 以外のエンコーディング指定は拒否
      // - BOM・改行コードの指定が無ければ既存ファイルを読んで引き継ぐ（create モードでは読まない）。
      //   overwrite モードで既存ファイルが読めない（無い・権限なし・大きすぎ・バイナリ）場合は
      //   引き継がずに続行し、それ以外のモードや予期しないエラーは送出する
      // - 改行コードを統一し、BOM を付与/除去したうえで、整形後のサイズでも上限を再確認する
      const encodeForWrite = async (
        p: ResolvedPath,
        content: string,
        opts: Partial<WriteTextAtomicOptions>,
        mode: WriteMode,
      ): Promise<string> => {
        enforceWriteSize(Buffer.byteLength(content));
        if (opts.encoding && !/^utf-?8$/i.test(opts.encoding))
          throw new FsError(
            'parse_error',
            'SSH workspaces currently support UTF-8 text writes.',
          );
        let existing: ReadMeta | undefined;
        if (
          mode !== 'create' &&
          (opts.bom === undefined || opts.lineEnding === undefined)
        ) {
          try {
            existing = metadata(
              await request<RemoteRead>('read', { path: remotePath(p) }),
            );
          } catch (error) {
            if (
              mode !== 'overwrite' ||
              !(error instanceof FsError) ||
              ![
                'path_not_found',
                'permission_denied',
                'file_too_large',
                'binary_file',
              ].includes(error.kind)
            )
              throw error;
          }
        }
        const lineEnding = opts.lineEnding ?? existing?.lineEnding;
        let encoded = lineEnding
          ? content.replace(/\r?\n/g, lineEnding === 'crlf' ? '\r\n' : '\n')
          : content;
        const bom = opts.bom ?? existing?.bom;
        if (bom === true && !encoded.startsWith('\ufeff'))
          encoded = '\ufeff' + encoded;
        if (bom === false) encoded = encoded.replace(/^\ufeff/, '');
        enforceWriteSize(Buffer.byteLength(encoded));
        return encoded;
      };
      // 【補足】WorkspaceFileSystem インターフェースの実装本体（オブジェクトリテラル）。
      // 各メソッドは後で withAudit で包み直され、FsError 時に fs.denied が記録される。
      const fileSystem: WorkspaceFileSystem = {
        // 【補足】resolve はリモートに問い合わせず、ローカル形式のパスへの変換と信頼ゲートのみ行う。
        async resolve(input, intent) {
          try {
            assertOpen();
            assertTrustedForIntent(options.trusted, intent);
            return localPath(input);
          } catch (error) {
            audit.recordDenied(ctx, {
              intent,
              input,
              errorKind:
                error instanceof FsError ? error.kind : 'internal_error',
              message: error instanceof Error ? error.message : String(error),
            });
            throw error;
          }
        },
        stat: (p) => request<FsStat>('stat', { path: remotePath(p) }),
        // 【補足】リモートのファイル全文を取得し、ローカルで行の窓（line/limit）とバイト上限（maxBytes）を
        // 適用して返す。
        // - MAX_TEXT_SCAN_BYTES 超のファイルは常に拒否、MAX_READ_BYTES 超は窓指定が無ければ拒否
        // - maxBytes で切る場合、UTF-8 の継続バイト（0b10xxxxxx）の途中で切らないよう、切断位置を
        //   文字の先頭まで戻す（`(byte & 0xc0) === 0x80` が継続バイトの判定）
        // - truncated は返した内容が BOM 除去後の全文と異なるか、hasMore は続きがあるか
        async readText(p, opts = {}) {
          if (opts.cursor)
            throw new FsError(
              'parse_error',
              'SSH text cursors are not supported; use line and limit.',
            );
          const read = await request<RemoteRead>('read', {
            path: remotePath(p),
          });
          if (
            read.sizeBytes > MAX_TEXT_SCAN_BYTES ||
            (read.sizeBytes > MAX_READ_BYTES &&
              opts.line === undefined &&
              opts.limit === undefined &&
              opts.maxBytes === undefined)
          ) {
            throw new FsError(
              'file_too_large',
              'Use line and limit to read a large remote file.',
            );
          }
          for (const value of [opts.line, opts.limit, opts.maxBytes]) {
            if (
              value !== undefined &&
              (!Number.isSafeInteger(value) || value < 1)
            )
              throw new FsError(
                'parse_error',
                'Read bounds must be positive integers.',
              );
          }
          if (opts.maxBytes !== undefined && opts.maxBytes > MAX_READ_BYTES)
            throw new FsError(
              'file_too_large',
              'Requested read exceeds the byte limit.',
            );
          const text = read.content.replace(/^\ufeff/, '');
          const lines = text.split('\n');
          const lineCount =
            lines.length - (text.endsWith('\n') || text === '' ? 1 : 0);
          const start = (opts.line ?? 1) - 1;
          let content = lines
            .slice(
              start,
              opts.limit === undefined ? undefined : start + opts.limit,
            )
            .join('\n');
          const maxBytes = opts.maxBytes ?? MAX_READ_BYTES;
          const bytes = Buffer.from(content);
          if (bytes.length > maxBytes) {
            let end = maxBytes;
            while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end--;
            content = bytes.subarray(0, end).toString('utf8');
          }
          const hasMore =
            bytes.length > maxBytes ||
            (opts.limit !== undefined && start + opts.limit < lineCount);
          return {
            content,
            meta: {
              ...metadata(read),
              truncated: content !== text,
              hasMore,
              originalLineCount: lineCount,
            },
          };
        },
        // 【補足】readBytes は readBytesWindow の薄いラッパー。窓指定なしでファイル全体が収まらない
        // （truncated）場合はエラーにする。readBytesWindow はリモートから base64 でバイト列を受け取り、
        // 全体を返せたときだけ内容ハッシュを付ける。
        async readBytes(p, opts) {
          const read = await fileSystem.readBytesWindow(p, opts);
          if (!opts && read.truncated)
            throw new FsError(
              'file_too_large',
              'Use a byte window to read a large remote file.',
            );
          return read.buffer;
        },
        async readBytesWindow(p, opts = {}) {
          if (
            opts.maxBytes !== undefined &&
            (!Number.isSafeInteger(opts.maxBytes) ||
              opts.maxBytes < 1 ||
              opts.maxBytes > MAX_READ_BYTES)
          )
            throw new FsError('parse_error', 'Invalid byte window size.');
          if (
            opts.offset !== undefined &&
            (!Number.isSafeInteger(opts.offset) || opts.offset < 0)
          )
            throw new FsError('parse_error', 'Invalid byte window offset.');
          const read = await request<{
            data: string;
            sizeBytes: number;
            hash: ContentHash;
          }>('readBytes', {
            path: remotePath(p),
            offset: opts.offset ?? 0,
            maxBytes: opts.maxBytes ?? MAX_READ_BYTES,
          });
          const buffer = Buffer.from(read.data, 'base64');
          const offset = opts.offset ?? 0;
          const truncated = offset > 0 || buffer.length < read.sizeBytes;
          return {
            buffer,
            sizeBytes: read.sizeBytes,
            returnedBytes: buffer.length,
            offset,
            truncated,
            ...(truncated ? {} : { hash: read.hash }),
          };
        },
        list: (p, opts = {}) =>
          request<FsEntry[]>('list', { path: remotePath(p), ...opts }),
        // 【補足】glob の結果（リモートパス）をローカル形式に変換して返す。`Object.assign` で配列に
        // truncated プロパティを後付けしている（JS では配列もオブジェクトなので任意のプロパティを持てる）。
        async glob(pattern, opts = {}) {
          const result = await request<{
            paths: string[];
            truncated?: boolean;
          }>('glob', {
            pattern,
            path: opts.cwd
              ? remotePath(opts.cwd)
              : options.connection.directory,
            maxResults: opts.maxResults,
            includeIgnored: opts.includeIgnored,
          });
          return Object.assign(
            result.paths.map(localPath),
            result.truncated ? { truncated: true } : {},
          );
        },
        // 【補足】書き込み系。mode（create / replace / overwrite）と expectedHash（楽観的排他制御:
        // 読んだ時点からファイルが変わっていないことの確認）はリモート側で検証される。
        async writeTextAtomic(p, content, opts) {
          const encoded = await encodeForWrite(p, content, opts, opts.mode);
          const result = await request<Omit<WriteTextAtomicOutcome, 'meta'>>(
            'write',
            {
              path: remotePath(p),
              content: encoded,
              mode: opts.mode,
              expectedHash: opts.expectedHash,
            },
          );
          return { ...result, meta: metadata({ ...result, content: encoded }) };
        },
        async writeTextOverwrite(p, content, opts = {}) {
          const encoded = await encodeForWrite(p, content, opts, 'overwrite');
          const result = await request<Omit<WriteTextAtomicOutcome, 'meta'>>(
            'write',
            { path: remotePath(p), content: encoded, mode: 'overwrite' },
          );
          return { ...result, meta: metadata({ ...result, content: encoded }) };
        },
        async writeText(p, content, opts) {
          await fileSystem.writeTextOverwrite(p, content, opts);
        },
        // 【補足】部分置換の編集。リモートで読む → expectedHash の一致確認 → oldText の存在確認 →
        // （expectedHash 指定時のみ）一意に一致することを確認 → 最初の一致を置換 → 読んだ時点の
        // ハッシュを expectedHash にして replace モードで書き戻す（間に他者の変更があれば失敗する）。
        // replace の第 2 引数を関数にしているのは、newText 中の `$&` などの置換パターンを
        // 特別扱いさせず文字どおりに挿入するため。
        // 【注意】expectedHash 未指定のときは複数一致を拒否せず、最初の一致だけを置換する実装になっている。
        async edit(p, oldText, newText, opts = {}) {
          const read = await request<RemoteRead>('read', {
            path: remotePath(p),
          });
          if (opts.expectedHash && opts.expectedHash !== read.hash)
            throw new FsError(
              'hash_mismatch',
              'Remote file changed. Read it again before editing.',
            );
          if (!oldText || !read.content.includes(oldText))
            throw new FsError(
              'text_not_found',
              'Text was not found in the remote file.',
            );
          if (
            opts.expectedHash !== undefined &&
            read.content.split(oldText).length !== 2
          )
            throw new FsError(
              'ambiguous_text_match',
              'Text matches more than once.',
            );
          const result = await fileSystem.writeTextAtomic(
            p,
            read.content.replace(oldText, () => newText),
            {
              mode: 'replace',
              expectedHash: read.hash,
              bom: metadata(read).bom,
              lineEnding: metadata(read).lineEnding,
            },
          );
          return {
            writtenBytes: result.sizeBytes,
            hash: result.hash,
            meta: result.meta,
          };
        },
        editAtomic: (p, oldText, newText, opts) =>
          fileSystem.edit(p, oldText, newText, opts),
        // 【補足】バイナリのアップロード書き込み（create モード固定、base64 で送信）。
        // 【注意】上限はここで 16 MiB に固定されており、policy.ts の MAX_UPLOAD_BYTES（50 MiB。
        // 「アップロードルートと fs 境界でこの 1 つの定数を共有する」と説明されている）とは異なる。
        // SSH 越しの転送量を抑えるための意図的な値と思われる【推測】。
        async writeBytesAtomic(p, data) {
          assertCanWrite();
          enforceWriteSize(data.length, 16 * 1024 * 1024);
          return request('write', {
            path: remotePath(p),
            data: data.toString('base64'),
            mode: 'create',
          });
        },
        async mkdir(p, opts) {
          await request('mkdir', {
            path: remotePath(p),
            recursive: opts?.recursive ?? false,
          });
        },
      };
      // 【補足】withAudit: 各メソッドを包み、FsError で失敗したら fs.denied を監査記録してから再送出する
      // 高階関数。edit → writeTextAtomic のようにメソッドが入れ子で呼ばれると同じエラーが複数の
      // ラッパーを通過するため、記録済みのエラーを WeakSet（弱参照の集合。エラーオブジェクトが不要に
      // なれば GC で自動的に消える）で覚えて二重記録を防ぐ。
      // ジェネリクスの `Args extends [string, ...unknown[]]` は「第 1 引数が string のタプル」を表し、
      // args[0]（パスまたは glob パターン）を監査の input として使えるようにしている。
      const denied = new WeakSet<FsError>();
      const withAudit =
        <Args extends [string, ...unknown[]], Result>(
          intent: Intent,
          action: (...args: Args) => Promise<Result>,
        ) =>
        async (...args: Args): Promise<Result> => {
          try {
            return await action(...args);
          } catch (error) {
            if (error instanceof FsError && !denied.has(error)) {
              denied.add(error);
              audit.recordDenied(ctx, {
                intent,
                input: args[0],
                errorKind: error.kind,
                hint: error.hint,
                message: error.message,
                ...(intent === 'glob' ? { pattern: args[0] } : {}),
              });
            }
            throw error;
          }
        };
      // 【補足】メソッドを包んだ版で置き換える。editAtomic・writeText・readBytes などは内部で
      // `fileSystem.xxx` を呼び出し時点で参照するため、包んだ後の版が使われる。
      fileSystem.stat = withAudit('stat', fileSystem.stat);
      fileSystem.readText = withAudit('read', fileSystem.readText);
      fileSystem.readBytes = withAudit('read', fileSystem.readBytes);
      fileSystem.readBytesWindow = withAudit(
        'read',
        fileSystem.readBytesWindow,
      );
      fileSystem.list = withAudit('list', fileSystem.list);
      fileSystem.glob = withAudit('glob', fileSystem.glob);
      fileSystem.writeTextAtomic = withAudit(
        'write',
        fileSystem.writeTextAtomic,
      );
      fileSystem.writeTextOverwrite = withAudit(
        'write',
        fileSystem.writeTextOverwrite,
      );
      fileSystem.edit = withAudit('edit', fileSystem.edit);
      fileSystem.writeBytesAtomic = withAudit(
        'write',
        fileSystem.writeBytesAtomic,
      );
      fileSystem.mkdir = withAudit('write', fileSystem.mkdir);
      return fileSystem;
    },
  };
}
