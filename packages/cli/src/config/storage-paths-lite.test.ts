/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import {
  expandsAgainstHome,
  getGlobalQwenDirLite,
  getSystemDefaultsPath,
  getSystemSettingsPath,
  isFullyQualifiedPath,
  passedEnvironment,
  readEnvironmentVariable,
  spawnedEnvironmentView,
} from './storage-paths-lite.js';

// 【補足】このファイルの役割: storage-paths-lite.ts の単体テスト。このモジュールは、core を import せずに
// 設定ファイルの場所（~/.qwen、システム設定のパスなど）を求める軽量版で、qwen serve（デーモン）の起動初期や
// settings.ts の readSettingsSnapshot() などから使われる。主な検証点:
//   1. QWEN_HOME の解釈（~ 展開など）が core の Storage.getGlobalQwenDir() と完全に一致すること
//   2. 環境変数オブジェクトを「子プロセスを spawn したときに実際に渡る形」で読むこと
//      （値は文字列化される、undefined は渡らない、プロトタイプ継承のキーも渡る、NUL や '=' を含む名前は不正）
//   3. Windows では環境変数名の大文字小文字を区別せず、複数の表記がある場合はソート順で先の表記が使われること
// デーモンが別のワークスペース用に子プロセス（セッションホスト）を起動する際、親が計算した設定の場所と
// 子が実際に見る場所が食い違わないようにするのが目的。
// process.platform を Object.defineProperty で一時的に書き換えて（runOn）、Linux 上でも Windows の挙動を検証する。

describe('settings locations in a given environment', () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const runOn = (value: string) =>
    Object.defineProperty(process, 'platform', { value });
  const home = path.resolve('/located', 'qwen-home');
  const settingsPath = path.resolve('/located', 'settings.json');
  const defaultsPath = path.resolve('/located', 'system-defaults.json');

  afterEach(() => {
    Object.defineProperty(process, 'platform', platform);
    vi.unstubAllEnvs();
  });

  it.each([
    ['~', true],
    ['~/qwen', true],
    ['~\\qwen', true],
    ['~qwen', false],
    ['qwen/~', false],
    ['', false],
  ])(
    'treats %j as expanding against the home directory: %s',
    (dir, expected) => {
      expect(expandsAgainstHome(dir)).toBe(expected);
    },
  );

  // A session host locates its user directory with core's Storage; the
  // evaluation must locate the same one.
  //
  // 日本語
  // セッションホストはコアの Storage でユーザーディレクトリを特定する。
  // 評価でも同じ場所を特定する必要がある。
  it.each(['~', '~/qwen', '~\\qwen', '~qwen', 'qwen', home, '', undefined])(
    'locates QWEN_HOME=%j where core does',
    (value) => {
      vi.stubEnv('QWEN_HOME', value);

      expect(getGlobalQwenDirLite()).toBe(Storage.getGlobalQwenDir());
      expect(getGlobalQwenDirLite({ QWEN_HOME: value })).toBe(
        Storage.getGlobalQwenDir(),
      );
    },
  );

  // 【補足】Object.create({ INHERITED: ... }) でプロトタイプにキーを持つオブジェクトを作る。spawn は継承された
  // キーも渡すため、passedEnvironment も同様に含める必要がある。数値や null は文字列 '123' / 'null' に変換される。
  it('passes on what spawn passes on: inherited keys, and every value but undefined as a string', () => {
    const environment = Object.assign(
      Object.create({ INHERITED: 'from the prototype' }),
      {
        NUMBER: 123,
        NULL: null,
        ZERO: 0,
        FALSE: false,
        EMPTY: '',
        UNSET: undefined,
        'UNSET=': undefined,
        TEXT: 'text',
      },
    ) as NodeJS.ProcessEnv;

    expect({ ...passedEnvironment(environment) }).toStrictEqual({
      NUMBER: '123',
      NULL: 'null',
      ZERO: '0',
      FALSE: 'false',
      EMPTY: '',
      TEXT: 'text',
      INHERITED: 'from the prototype',
    });
    expect(readEnvironmentVariable(environment, 'INHERITED')).toBe(
      'from the prototype',
    );
  });

  it.each([undefined, null, '', 0, false])(
    'refuses %j for an environment, for which spawn passes on its own',
    (environment) => {
      expect(() =>
        passedEnvironment(environment as unknown as NodeJS.ProcessEnv),
      ).toThrow(TypeError);
    },
  );

  it.each<[string, unknown]>([
    ['a Symbol value', { MODE: Symbol('plan') }],
    ['a NUL byte in a name', { 'MO\0DE': 'plan' }],
    ['a NUL byte in a value', { MODE: 'pl\0an' }],
    ['a NUL byte in a value that is not a string', { MODE: ['pl\0an'] }],
    ['a name that contains =', { 'MODE=alt': 'plan' }],
    ['a name that starts with =', { '=MODE': 'plan' }],
  ])(
    'refuses %s, which a process would not receive as it is',
    (_name, environment) => {
      runOn('linux');

      expect(() => passedEnvironment(environment as NodeJS.ProcessEnv)).toThrow(
        TypeError,
      );
    },
  );

  // 【補足】エラーメッセージには変数名だけを含め、値は含めない。環境変数の値には API キーなどの秘密情報が
  // 入りうるため、ログやエラー表示から漏れないようにする。
  it('names the variable it refuses, and not its value', () => {
    runOn('linux');
    const unreadable = Object.defineProperty({}, 'MODE', {
      enumerable: true,
      get() {
        throw new Error('unreadable');
      },
    }) as NodeJS.ProcessEnv;

    expect(() => passedEnvironment({ 'MODE=alt': 'secret' })).toThrow(
      /^The environment variable "MODE=alt" cannot be passed on as it is\.$/,
    );
    expect(() => passedEnvironment({ MODE: 'sec\0ret' })).toThrow(
      /^The environment variable "MODE" cannot be passed on as it is\.$/,
    );
    expect(() => passedEnvironment(unreadable)).toThrow(
      /^The environment variable "MODE" cannot be read: unreadable$/,
    );
  });

  // The oracle for the model: what a real child process reads.
  //
  // 日本語
  // モデルとの比較に使う正解は、実際の子プロセスから読み取った値。
  // 【補足】実際に node の子プロセスを spawnSync で起動し、子が process.env で読んだ値と
  // spawnedEnvironmentView() の予測が一致するかを比較する（実装の推測ではなく実物を正解とするテスト）。
  it('agrees with what a spawned process reads from its process.env', () => {
    const names = [
      'INHERITED',
      'NUMBER',
      'NULL',
      'EMPTY',
      'UNSET',
      'MODE',
      'mode',
      '0',
      '01',
    ];
    const environment = Object.assign(
      Object.create({ INHERITED: 'from the prototype' }),
      {
        NUMBER: 123,
        NULL: null,
        EMPTY: '',
        UNSET: undefined,
        MODE: 'plan',
        mode: 'default',
        '0': 'an index',
        '01': 'padded',
      },
    ) as NodeJS.ProcessEnv;
    const child = spawnSync(
      process.execPath,
      [
        '-e',
        `process.stdout.write(JSON.stringify(${JSON.stringify(names)}.map((name) => process.env[name] ?? null)))`,
      ],
      { env: environment, encoding: 'utf8' },
    );
    const view = spawnedEnvironmentView(environment);

    expect(JSON.parse(child.stdout)).toEqual(
      names.map((name) => view[name] ?? null),
    );
  });

  it('passes on a Windows name that starts with =, but not one split by =', () => {
    runOn('win32');

    // Windows keeps the current directory of each drive under such a name.
    //
    // 日本語
    // Windows はドライブごとのカレントディレクトリをこのような名前で保持する。
    expect({ ...passedEnvironment({ '=C:': 'C:\\qwen' }) }).toStrictEqual({
      '=C:': 'C:\\qwen',
    });
    expect(() => passedEnvironment({ '=C:=alt': 'C:\\qwen' })).toThrow(
      TypeError,
    );
  });

  it('reads an inherited key on Windows too', () => {
    runOn('win32');

    expect(
      readEnvironmentVariable(
        Object.create({ qwen_home: home }) as NodeJS.ProcessEnv,
        'QWEN_HOME',
      ),
    ).toBe(home);
  });

  it('enumerates only the names spawn passes on, and on Windows finds any spelling', () => {
    runOn('win32');
    const view = spawnedEnvironmentView({
      MODE: 'plan',
      mode: 'default',
      zeta: 'last',
    });

    expect(Object.keys(view)).toEqual(['MODE', 'zeta']);
    expect(view['mode']).toBe('plan');
    expect(view['Mode']).toBe('plan');
    expect(view['ZETA']).toBe('last');
    expect('mode' in view).toBe(true);
    expect('ZETA' in view).toBe(true);
    expect('other' in view).toBe(false);
  });

  it.each(['linux', 'win32'])(
    'leaves out names like an array index, which process.env does not return, on %s',
    (platformName) => {
      runOn(platformName);
      const environment = {
        '0': 'zero',
        '4294967294': 'the last index',
        '4294967295': 'not an index',
        '01': 'padded',
        MODE: 'plan',
      };

      expect({ ...spawnedEnvironmentView(environment) }).toStrictEqual({
        '4294967295': 'not an index',
        '01': 'padded',
        MODE: 'plan',
      });
      expect(readEnvironmentVariable(environment, '0')).toBeUndefined();
    },
  );

  it('finds a name spelled in another case on Windows', () => {
    runOn('win32');

    expect(getGlobalQwenDirLite({ qwen_home: home })).toBe(home);
    expect(
      getSystemSettingsPath({ Qwen_Code_System_Settings_Path: settingsPath }),
    ).toBe(settingsPath);
    expect(
      getSystemDefaultsPath({ qwen_code_system_defaults_path: defaultsPath }),
    ).toBe(defaultsPath);
  });

  it('passes on the first spelling in sorted order on Windows, as spawn does', () => {
    runOn('win32');
    const other = path.resolve('/other');

    // Upper case sorts first, so the exact name wins over other spellings.
    //
    // 日本語
    // 大文字がソート順で先になるため、目的の表記がほかの表記より優先される。
    expect(getGlobalQwenDirLite({ qwen_home: other, QWEN_HOME: home })).toBe(
      home,
    );
    expect(getGlobalQwenDirLite({ qwen_home: other, Qwen_Home: home })).toBe(
      home,
    );
    // A first spelling without a value is not passed on at all.
    //
    // 日本語
    // ソート順の先頭にある表記に値がなければ、変数自体を渡さない。
    expect(
      getGlobalQwenDirLite({ QWEN_HOME: undefined, qwen_home: other }),
    ).toBe(path.join(os.homedir(), '.qwen'));
  });

  // 【補足】Windows での「完全修飾パス（ドライブ文字付き、または UNC パス \\server\share）」の判定。
  // '\\qwen'（現在のドライブのルート相対）や 'C:qwen'（ドライブ相対）は、カレントディレクトリに依存するので完全修飾ではない。
  it.each([
    ['C:\\qwen', true],
    ['c:/qwen', true],
    ['\\\\server\\share\\qwen', true],
    ['//server/share/qwen', true],
    ['\\\\?\\C:\\qwen', true],
    ['\\\\', false],
    ['\\\\server', false],
    ['\\qwen', false],
    ['/qwen', false],
    ['C:qwen', false],
    ['qwen', false],
  ])('on Windows, treats %s as fully qualified: %s', (location, expected) => {
    runOn('win32');

    expect(isFullyQualifiedPath(location)).toBe(expected);
  });

  it('matches names exactly on other platforms', () => {
    runOn('linux');

    expect(getGlobalQwenDirLite({ qwen_home: home })).toBe(
      path.join(os.homedir(), '.qwen'),
    );
  });
});
