/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import {
  getFsErrorMessage,
  getExecutionEnvironmentError,
} from './fsErrorMessages.js';

// 【補足】このファイルの役割: fsErrorMessages.ts の 2 つの関数の単体テスト。
//   - getFsErrorMessage(error, defaultMessage?): Node.js のファイル操作エラー（EACCES、ENOENT 等）を
//     ユーザー向けの分かりやすい英文メッセージに変換する。設定ファイル読み込み失敗時（packages/cli/src/config/settings.ts）
//     などで使われる。
//   - getExecutionEnvironmentError(error, platform?): エラーが「実行環境そのものの故障」
//     （ディスク容量不足・オープンファイル数上限・メモリ不足・ファイルシステムのアクセス拒否や I/O 失敗など）
//     かどうかを判定し、{ code, message } を返す。該当しなければ undefined。
//     セッション記録（transcript）の書き込み失敗などを利用者に正しく説明するために使われる。
// 判定方針は「誤判定を避ける」こと: 意味が操作次第で変わるエラーコード（EACCES など）は、
// syscall が open/close/write 等のファイル系であるか path があるといった「ファイルシステム由来の証拠」が
// ないと環境故障とみなさない。errno の数値は OS ごとに意味が違うため platform 引数で区別する。
// なお、いくつかのテスト名は中国語で書かれているため、各テストの直前に日本語の意味を補足している。

/**
 * Helper to create a mock NodeJS.ErrnoException
 *
 * 日本語
 * NodeJS.ErrnoException（code / path などを持つ Node.js のエラー）のモックを作るヘルパー。
 */
function createNodeError(
  code: string,
  message: string,
  path?: string,
): NodeJS.ErrnoException {
  const error = new Error(message) as NodeJS.ErrnoException;
  error.code = code;
  if (path) {
    error.path = path;
  }
  return error;
}

interface FsErrorCase {
  code: string;
  message: string;
  path?: string;
  expected: string;
}

interface FallbackErrorCase {
  value: unknown;
  expected: string;
}

// 【補足】この describe の前半は名前に反して getExecutionEnvironmentError のストレージ判定を検証している。
describe('getFsErrorMessage', () => {
  // 【補足】テスト名の意味:「%s（OS 名）の標準的なストレージエラーには統一された中立的なメッセージを使う」。
  // EDQUOT（ディスククォータ超過）と ENOSPC（空き容量なし）は、どの OS でも storage_insufficient になる。
  it.each(['linux', 'darwin', 'win32'] as const)(
    '%s 的标准存储错误使用统一中性提示',
    (platform) => {
      for (const code of ['EDQUOT', 'ENOSPC']) {
        const error = getExecutionEnvironmentError({ code }, platform);
        expect(error?.code).toBe('storage_insufficient');
        expect(error?.message).toBe(
          'The execution environment does not have enough available disk space to complete this operation. Free up disk space, then try again.',
        );
      }
    },
  );

  // 【補足】テスト名の意味:「プラットフォームごとに %s のストレージ errno %s を識別する」。
  // Node.js では libuv が名前を知らない errno だと code が付かず "Unknown system error -122" とだけ出る。
  // そこで OS ごとの数値（Linux: -28=ENOSPC, -122=EDQUOT / macOS: -28, -69=EDQUOT / Windows: -4055）で判定する。
  // ただし syscall が close 等のファイル系であるか、メッセージ末尾に ", close" がある場合に限る
  // （errno だけ、または connect のようなネットワーク系 syscall なら undefined）。
  it.each([
    ['linux', -28],
    ['linux', -122],
    ['darwin', -28],
    ['darwin', -69],
    ['win32', -4055],
  ] as const)('按平台识别 %s 的存储 errno %s', (platform, errno) => {
    const message = `Unknown system error ${errno}: Unknown system error ${errno}, close`;
    expect(
      getExecutionEnvironmentError({ errno, syscall: 'close' }, platform)?.code,
    ).toBe('storage_insufficient');
    expect(getExecutionEnvironmentError(message, platform)?.code).toBe(
      'storage_insufficient',
    );
    expect(getExecutionEnvironmentError({ errno }, platform)).toBeUndefined();
    expect(
      getExecutionEnvironmentError({ errno, syscall: 'connect' }, platform),
    ).toBeUndefined();
  });

  // 【補足】テスト名の意味:「%s では、他のプラットフォームの errno %s をストレージエラーと判定しない」。
  // 同じ数値でも OS によって意味が違うため（例: Linux の -69 はストレージとは無関係）。
  it.each([
    ['linux', -69],
    ['linux', -4055],
    ['darwin', -122],
    ['darwin', -4055],
    ['win32', -28],
    ['win32', -69],
    ['win32', -122],
  ] as const)('不将 %s 的其他平台 errno %s 判为存储错误', (platform, errno) => {
    expect(
      getExecutionEnvironmentError({ errno, syscall: 'close' }, platform),
    ).toBeUndefined();
  });
  // 【補足】テスト名の意味:「Linux のファイルシステム呼び出し %s が返す、名前のない（code が数値文字列の）クォータエラーを識別する」。
  it.each(['close', 'fsync', 'write'])(
    '识别 Linux 文件系统调用 %s 返回的未命名配额错误',
    (syscall) => {
      expect(
        getExecutionEnvironmentError(
          { code: 'Unknown system error -122', errno: -122, syscall },
          'linux',
        )?.code,
      ).toBe('storage_insufficient');
    },
  );

  // 【補足】テスト名の意味:「Linux のシリアライズ（文字列化）されたエラーを識別し、cause で包まれた場合にも対応する」。
  // エラーがプロセス間などで文字列化されても、別のエラーの cause（原因）に入れ子にされても判定できること。
  it('识别 Linux 序列化错误并支持 cause 包装', () => {
    const error = new Error(
      'Unknown system error -122: Unknown system error -122, close',
    );
    expect(getExecutionEnvironmentError(error.message, 'linux')?.code).toBe(
      'storage_insufficient',
    );
    expect(
      getExecutionEnvironmentError(
        new Error('Session failed', { cause: error }),
        'linux',
      )?.code,
    ).toBe('storage_insufficient');
  });

  // 【補足】テスト名の意味:「他プラットフォームの errno、課金（billing）エラー、システムコールの証拠がない数値を
  // ストレージクォータと誤判定しない」。例えば 'Billing Group quota exceeded: 122' はクラウド課金の
  // クォータであってディスクの話ではないので undefined になるべき。
  it('不把其他平台 errno、计费错误或缺少系统调用证据的数值当成存储配额', () => {
    const error = Object.assign(
      new Error('Unknown system error -122: Unknown system error -122, close'),
      { errno: -122, syscall: 'close' },
    );
    expect(getExecutionEnvironmentError(error, 'darwin')).toBeUndefined();
    expect(
      getExecutionEnvironmentError(error.message, 'win32'),
    ).toBeUndefined();
    expect(
      getExecutionEnvironmentError({ errno: -122 }, 'linux'),
    ).toBeUndefined();
    expect(
      getExecutionEnvironmentError({ code: 122 }, 'linux'),
    ).toBeUndefined();
    expect(
      getExecutionEnvironmentError(
        'Billing Group quota exceeded: 122',
        'linux',
      ),
    ).toBeUndefined();
  });

  // 【補足】テスト名の意味:「未知のエラーの cause が循環参照していても無限にたどらない」。
  // error.cause = error のような自己参照で cause チェーンをたどる処理が無限ループしないこと。
  it('未知错误的循环 cause 不会无限遍历', () => {
    const error = Object.assign(new Error('Unknown'), {
      cause: undefined as unknown,
    });
    error.cause = error;
    expect(getExecutionEnvironmentError(error)).toBeUndefined();
  });
  // 【補足】ここからが getFsErrorMessage 本来のテスト。既知のエラーコードごとに、path がある場合は
  // メッセージにパスを含め、ない場合はパスなしの文になることをテーブル駆動（it.each）で確認する。
  // it.each のテスト名中の $code / $path は、各ケースのオブジェクトのプロパティ値で置き換えられる。
  describe('known filesystem error codes', () => {
    const testCases: FsErrorCase[] = [
      {
        code: 'EACCES',
        message: 'EACCES: permission denied',
        path: '/etc/gemini-cli/settings.json',
        expected:
          "Permission denied: cannot access '/etc/gemini-cli/settings.json'. Check the file or directory permissions.",
      },
      {
        code: 'EACCES',
        message: 'EACCES: permission denied',
        expected: 'Permission denied. Check the file or directory permissions.',
      },
      {
        code: 'ENOENT',
        message: 'ENOENT: no such file or directory',
        path: '/nonexistent/file.txt',
        expected:
          "File or directory not found: '/nonexistent/file.txt'. Check if the path exists and is spelled correctly.",
      },
      {
        code: 'ENOENT',
        message: 'ENOENT: no such file or directory',
        expected:
          'File or directory not found. Check if the path exists and is spelled correctly.',
      },
      {
        code: 'ENOSPC',
        message: 'ENOSPC: no space left on device',
        expected:
          'The execution environment does not have enough available disk space to complete this operation. Free up disk space, then try again.',
      },
      {
        code: 'EDQUOT',
        message: 'EDQUOT: disk quota exceeded',
        expected:
          'The execution environment does not have enough available disk space to complete this operation. Free up disk space, then try again.',
      },
      {
        code: 'EISDIR',
        message: 'EISDIR: illegal operation on a directory',
        path: '/some/directory',
        expected:
          "Path is a directory, not a file: '/some/directory'. Please provide a path to a file instead.",
      },
      {
        code: 'EISDIR',
        message: 'EISDIR: illegal operation on a directory',
        expected:
          'Path is a directory, not a file. Please provide a path to a file instead.',
      },
      {
        code: 'EROFS',
        message: 'EROFS: read-only file system',
        expected:
          'Read-only file system. Ensure the file system allows write operations.',
      },
      {
        code: 'EPERM',
        message: 'EPERM: operation not permitted',
        path: '/protected/file',
        expected:
          "Operation not permitted: '/protected/file'. Ensure you have the required permissions for this action.",
      },
      {
        code: 'EPERM',
        message: 'EPERM: operation not permitted',
        expected:
          'Operation not permitted. Ensure you have the required permissions for this action.',
      },
      {
        code: 'EEXIST',
        message: 'EEXIST: file already exists',
        path: '/existing/file',
        expected:
          "File or directory already exists: '/existing/file'. Try using a different name or path.",
      },
      {
        code: 'EEXIST',
        message: 'EEXIST: file already exists',
        expected:
          'File or directory already exists. Try using a different name or path.',
      },
      {
        code: 'EBUSY',
        message: 'EBUSY: resource busy or locked',
        path: '/locked/file',
        expected: "Resource busy or locked: '/locked/file'. Try again later.",
      },
      {
        code: 'EBUSY',
        message: 'EBUSY: resource busy or locked',
        expected: 'Resource busy or locked. Try again later.',
      },
      {
        code: 'EMFILE',
        message: 'EMFILE: too many open files',
        expected:
          'The execution environment has reached the limit on open files and cannot complete this operation.',
      },
      {
        code: 'ENFILE',
        message: 'ENFILE: file table overflow',
        expected:
          'The execution environment has reached the limit on open files and cannot complete this operation.',
      },
    ];

    it.each(testCases)(
      'returns friendly message for $code (path: $path)',
      ({ code, message, path, expected }) => {
        const error = createNodeError(code, message, path);
        expect(getFsErrorMessage(error)).toBe(expected);
      },
    );
  });

  // 【補足】未知のコードは「元のメッセージ (コード)」の形式になる。code: 'toString' のケースは、
  // コード→メッセージ対応表をオブジェクトで引くとき Object.prototype.toString を誤って拾わないこと
  // （プロトタイプ汚染的な誤動作の防止）を確認している。
  describe('unknown node error codes', () => {
    const testCases: FsErrorCase[] = [
      {
        code: 'EUNKNOWN',
        message: 'Some unknown error occurred',
        expected: 'Some unknown error occurred (EUNKNOWN)',
      },
      {
        code: 'toString',
        message: 'Unexpected error',
        path: '/some/path',
        expected: 'Unexpected error (toString)',
      },
    ];

    it.each(testCases)(
      'includes code in fallback message for $code',
      ({ code, message, path, expected }) => {
        const error = createNodeError(code, message, path);
        expect(getFsErrorMessage(error)).toBe(expected);
      },
    );
  });

  // 【補足】Node.js のエラーでない値（普通の Error、文字列、数値）や null/undefined が来ても
  // 例外を投げずに何らかのメッセージを返すこと。第 2 引数で既定メッセージを差し替えられること。
  describe('non-node and nullish errors', () => {
    const fallbackCases: FallbackErrorCase[] = [
      {
        value: new Error('Something went wrong'),
        expected: 'Something went wrong',
      },
      { value: 'string error', expected: 'string error' },
      { value: 12345, expected: '12345' },
      { value: null, expected: 'An unknown error occurred' },
      { value: undefined, expected: 'An unknown error occurred' },
    ];

    it.each(fallbackCases)(
      'returns a message for $value',
      ({ value, expected }) => {
        expect(getFsErrorMessage(value)).toBe(expected);
      },
    );

    it.each([null, undefined] as const)(
      'uses custom default for %s',
      (value) => {
        expect(getFsErrorMessage(value, 'Custom default')).toBe(
          'Custom default',
        );
      },
    );
  });
});

// 【補足】describe 名の意味:「明確な実行環境エラー」。ストレージ以外の環境故障の分類を検証する。
// cases は [エラーコード, 期待する分類コード] の対応表（as const で読み取り専用のタプル型に固定）。
describe('明确的执行环境错误', () => {
  const cases = [
    ['EACCES', 'filesystem_access_denied'],
    ['EPERM', 'filesystem_access_denied'],
    ['EROFS', 'filesystem_access_denied'],
    ['EMFILE', 'open_files_limit_reached'],
    ['ENFILE', 'open_files_limit_reached'],
    ['EIO', 'filesystem_io_failed'],
    ['ESTALE', 'filesystem_io_failed'],
    ['ENOMEM', 'memory_insufficient'],
    ['EBUSY', 'filesystem_busy'],
    ['ETXTBSY', 'filesystem_busy'],
  ] as const;
  // 【補足】テスト名の意味:「%s で、ファイルシステムの証拠（syscall: 'open' と path）を持つ標準システムエラーを識別する」。
  // あわせて次を確認している:
  //   - 利用者向けメッセージに「管理者」「権限昇格」や内部パス（/private...）を含めない（情報漏えい・誤誘導の防止）
  //   - Error オブジェクト・文字列化したメッセージ・cause で包んだもの、のどれでも同じ結果になる
  //   - getFsErrorMessage 側は EACCES/EPERM/EBUSY ならパスを含め、それ以外（EROFS を除く）は環境エラーと同じ文言
  it.each(['linux', 'darwin', 'win32'] as const)(
    '%s 识别具备文件系统证据的标准系统错误',
    (platform) => {
      for (const [code, expected] of cases) {
        const error = Object.assign(
          new Error(`${code}: operation failed, open '/private/session.jsonl'`),
          {
            code,
            syscall: 'open',
            path: '/private/session.jsonl',
          },
        );
        const presentation = getExecutionEnvironmentError(error, platform);
        expect(presentation?.code).toBe(expected);
        expect(presentation?.message).not.toMatch(
          /administrator|elevated|\/private/,
        );
        expect(getExecutionEnvironmentError(error.message, platform)).toEqual(
          presentation,
        );
        expect(
          getExecutionEnvironmentError(
            new Error('Session failed', { cause: error }),
            platform,
          ),
        ).toEqual(presentation);
        if (['EACCES', 'EPERM', 'EBUSY'].includes(code)) {
          expect(getFsErrorMessage(error)).toContain('/private/session.jsonl');
        } else if (code !== 'EROFS') {
          expect(getFsErrorMessage(error)).toBe(presentation?.message);
        }
      }
    },
  );

  // 【補足】テスト名の意味:「%s にファイルシステムの証拠がない、または他のシステムコール由来の場合は環境故障と推定しない」。
  // コードだけ・connect（ネットワーク）由来なら undefined、path があれば判定される。
  it.each(['EACCES', 'EPERM', 'EIO', 'ESTALE', 'EBUSY'])(
    '%s 缺少文件系统证据或来自其他系统调用时不推断环境故障',
    (code) => {
      expect(getExecutionEnvironmentError({ code })).toBeUndefined();
      expect(
        getExecutionEnvironmentError(`${code}: operation failed`),
      ).toBeUndefined();
      expect(
        getExecutionEnvironmentError({
          code,
          syscall: 'connect',
          path: '/private/session',
        }),
      ).toBeUndefined();
      expect(
        getExecutionEnvironmentError(`${code}: operation failed, connect`),
      ).toBeUndefined();
      expect(
        getExecutionEnvironmentError({ code, path: '/private/session' }),
      ).toBeDefined();
    },
  );
  // 【補足】テスト名の意味:「%s はファイル操作の証拠がなくても資源不足として識別する」。
  // メモリ不足やオープンファイル数上限は、どの操作で起きても環境側の問題といえるため。
  it.each(['ENOMEM', 'EMFILE', 'ENFILE'])(
    '%s 无需文件操作证据即可识别资源不足',
    (code) => {
      expect(getExecutionEnvironmentError({ code })).toBeDefined();
      expect(
        getExecutionEnvironmentError(
          `${code}: resource limit reached, connect`,
        ),
      ).toBeDefined();
    },
  );
  // 【補足】テスト名の意味:「ファイル監視（watch）の上限をディスク容量不足とみなさず、矛盾するテキストで syscall を上書きしない」。
  // Linux では inotify の監視数上限でも ENOSPC が返るため、syscall: 'watch' なら容量不足ではない。
  // また構造化された syscall（connect）がある場合、メッセージ文中の ", close" より構造化情報を優先する。
  it('不把文件监听上限当作磁盘容量，也不从矛盾的文本覆盖 syscall', () => {
    expect(
      getExecutionEnvironmentError({
        code: 'ENOSPC',
        syscall: 'watch',
        message: 'ENOSPC: no space left on device',
      }),
    ).toBeUndefined();
    expect(
      getExecutionEnvironmentError('ENOSPC: no space left on device, watch'),
    ).toBeUndefined();
    expect(
      getExecutionEnvironmentError(
        {
          errno: -122,
          syscall: 'connect',
          message: 'Unknown system error -122: unknown, close',
        },
        'linux',
      ),
    ).toBeUndefined();
  });
  // 【補足】テスト名の意味:「システムコールの証拠がない ENOSPC のテキストは、ディスク容量と監視上限を区別できない」
  // → どちらか判断できないので undefined（分類しない）。
  it('没有系统调用证据的 ENOSPC 文本不区分磁盘容量和文件监听上限', () => {
    expect(
      getExecutionEnvironmentError('ENOSPC: no space left on device'),
    ).toBeUndefined();
  });
  // 【補足】テスト名の意味:「%s は直接には実行環境の故障と解釈しない」（ファイルが無い・引数不正・一時的に再試行可能、
  // はいずれも環境の故障ではない）。
  it.each(['ENOENT', 'EINVAL', 'EAGAIN'])(
    '%s 不直接解释为执行环境故障',
    (code) => {
      expect(
        getExecutionEnvironmentError({ code, syscall: 'open' }),
      ).toBeUndefined();
    },
  );
  // 【補足】テスト名の意味:「サーバー側のエラーやプロセス終了情報をローカルのメモリ不足とみなさない」。
  // 例: プロバイダー（LLM API）由来の ENOMEM、終了コード 137（SIGKILL、OOM Killer でよく見る）など。
  it('不把服务端或进程退出信息当成本地内存不足', () => {
    expect(
      getExecutionEnvironmentError({ code: 'ENOMEM', providerCode: '500' }),
    ).toBeUndefined();
    expect(
      getExecutionEnvironmentError({ code: 137, signal: 'SIGKILL' }),
    ).toBeUndefined();
    expect(
      getExecutionEnvironmentError('Process exited with code 137'),
    ).toBeUndefined();
  });
});
