/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from './config.js';

// 【補足】このファイルの役割: config.ts の loadConfig()（qwen-live デーモンの設定読み込み）のテスト。
// - 設定の優先順位「環境変数 > config.json > 組み込み既定値」を確認する。
// - 不正値は既定値に黙って戻さず、どの設定（config.json のキーか環境変数か）が悪いかを名指しする
//   エラーになることを、ポート・映像入力（visualInput）・proactive（能動発話機能）について網羅的に確認する。
// - loadConfig() は環境変数オブジェクトを引数で受け取るので、process.env を書き換えずに
//   `{ QWEN_LIVE_DATA_DIR: dataDir, ... }` のような偽の環境を渡して検証できる。
// - 各テストは一時ディレクトリ（mkdtemp）にデータディレクトリと config.json を作り、afterEach で削除する。

// 【補足】テストで作った一時ディレクトリの一覧。afterEach でまとめて削除する。
const temporaryDirectories: string[] = [];

// 【補足】OS の一時領域に空のデータディレクトリ（QWEN_LIVE_DATA_DIR に渡す場所）を作る。
async function temporaryDataDir(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'qwen-live-config-'));
  temporaryDirectories.push(directory);
  return directory;
}

// 【補足】指定した内容の config.json を置いたデータディレクトリを作る。unknown 型なので不正な形も渡せる。
async function dataDirWithConfig(config: unknown): Promise<string> {
  const dataDir = await temporaryDataDir();
  await writeFile(join(dataDir, 'config.json'), JSON.stringify(config));
  return dataDir;
}

// 【補足】コールバックが投げた例外のメッセージを返すヘルパー。投げなかったらテストを失敗させる。
// toThrow() では 1 つの文字列しか照合できないため、message に複数の部分文字列が含まれることを確認したいときに使う。
function thrownMessage(callback: () => unknown): string {
  try {
    callback();
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error('expected the callback to throw');
}

// 【補足】splice(0) で配列を空にしつつ中身を取り出し、全ディレクトリを並列に削除する。
afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe('loadConfig', () => {
  // 【補足】visualInput にスペルミスのキー（typo / sourc / cameraResoluton）があるとエラーになることを確認する。
  // it.each は配列の各要素でテストを繰り返すパラメータ化テスト（JUnit の @ParameterizedTest 相当）。%j はその値を JSON で表示する。
  it.each([{ typo: 1 }, { sourc: 'camera', cameraResoluton: 'native' }])(
    'rejects unknown visual input keys %j',
    async (visualInput) => {
      const dataDir = await dataDirWithConfig({
        realtimeApiKey: 'test',
        visualInput,
      });
      expect(() =>
        loadConfig({
          QWEN_LIVE_DATA_DIR: dataDir,
          QWEN_LIVE_VISUAL_SOURCE: 'camera',
        }),
      ).toThrow('unknown key(s):');
    },
  );

  // 【補足】画面（ディスプレイ）の指定 screenDisplayId に UUID を書いた場合、大文字でも受け付けて小文字に正規化することを確認する。
  it('accepts display UUIDs and normalizes their case', async () => {
    const dataDir = await dataDirWithConfig({
      realtimeApiKey: 'test',
      visualInput: { screenDisplayId: 'AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE' },
    });
    expect(
      loadConfig({ QWEN_LIVE_DATA_DIR: dataDir }).visualInput.screenDisplayId,
    ).toBe('aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee');
  });

  // 【補足】空文字・未知の名前・数値・オブジェクト・null・改行付き文字列など、不正な screenDisplayId を拒否することを確認する。
  it.each(['', 'secondary', 1, {}, null, 'primary\n'])(
    'rejects invalid display identity %j',
    async (screenDisplayId) => {
      const dataDir = await dataDirWithConfig({
        realtimeApiKey: 'test',
        visualInput: { screenDisplayId },
      });
      expect(() => loadConfig({ QWEN_LIVE_DATA_DIR: dataDir })).toThrow(
        'Invalid "visualInput.screenDisplayId"',
      );
    },
  );

  // 【補足】優先順位の総合テスト。同じ config.json に対して 3 パターンで読み込む:
  // 1. envWins: 環境変数をすべて指定 → 環境変数の値が採用される（'1024x576' のような文字列も {width,height} に解析される）。
  // 2. fileWins: 環境変数なし → config.json の値が採用される。
  // 3. defaults: 空のデータディレクトリ + API キーだけ → 組み込み既定値（モデル名・エンドポイント・
  //    proactive・既定バックエンド qwen-code @ 127.0.0.1:4170・port 0 = 空きポート自動割り当て）になる。
  it('applies env over file over built-in defaults', async () => {
    const dataDir = await dataDirWithConfig({
      realtimeApiKey: 'file-key',
      realtimeModel: 'file-model',
      voice: 'FileVoice',
      visualInput: {
        source: 'camera',
        mode: 'live-feed',
        fps: 2,
        cameraResolution: { width: 1600, height: 900 },
        cameraSnapshotResolution: { width: 3840, height: 2160 },
        liveResolution: { width: 1920, height: 1080 },
        snapshotResolution: { width: 2560, height: 1440 },
      },
      port: 4171,
    });

    const envWins = loadConfig({
      QWEN_LIVE_DATA_DIR: dataDir,
      DASHSCOPE_API_KEY: 'env-key',
      QWEN_LIVE_REALTIME_MODEL: 'env-model',
      QWEN_LIVE_VOICE: 'EnvVoice',
      QWEN_LIVE_VISUAL_SOURCE: 'screen',
      QWEN_LIVE_VISUAL_MODE: 'on-demand',
      QWEN_LIVE_VISUAL_FPS: '3',
      QWEN_LIVE_CAMERA_RESOLUTION: '1024x576',
      QWEN_LIVE_CAMERA_SNAPSHOT_RESOLUTION: '1920x1080',
      QWEN_LIVE_VISUAL_LIVE_RESOLUTION: '1024x576',
      QWEN_LIVE_VISUAL_SNAPSHOT_RESOLUTION: 'native',
      QWEN_LIVE_PORT: '4172',
    });
    expect(envWins.realtime.apiKey).toBe('env-key');
    expect(envWins.realtime.model).toBe('env-model');
    expect(envWins.realtime.voice).toBe('EnvVoice');
    expect(envWins.visualInput).toEqual({
      source: 'screen',
      mode: 'on-demand',
      screenDisplayId: 'primary',
      fps: 3,
      cameraResolution: { width: 1024, height: 576 },
      cameraSnapshotResolution: { width: 1920, height: 1080 },
      liveResolution: { width: 1024, height: 576 },
      snapshotResolution: 'native',
    });
    expect(envWins.port).toBe(4172);

    const fileWins = loadConfig({ QWEN_LIVE_DATA_DIR: dataDir });
    expect(fileWins.realtime.apiKey).toBe('file-key');
    expect(fileWins.realtime.model).toBe('file-model');
    expect(fileWins.realtime.voice).toBe('FileVoice');
    expect(fileWins.visualInput).toEqual({
      source: 'camera',
      mode: 'live-feed',
      screenDisplayId: 'primary',
      fps: 2,
      cameraResolution: { width: 1600, height: 900 },
      cameraSnapshotResolution: { width: 3840, height: 2160 },
      liveResolution: { width: 1920, height: 1080 },
      snapshotResolution: { width: 2560, height: 1440 },
    });
    expect(fileWins.port).toBe(4171);

    const defaults = loadConfig({
      QWEN_LIVE_DATA_DIR: await temporaryDataDir(),
      DASHSCOPE_API_KEY: 'env-key',
    });
    expect(defaults.realtime.model).toBe('qwen3.5-omni-plus-realtime');
    expect(defaults.realtime.endpoint).toBe('https://dashscope.aliyuncs.com');
    expect(defaults.visualInput).toEqual({
      source: 'screen',
      mode: 'on-demand',
      screenDisplayId: 'primary',
      fps: 1,
      cameraResolution: { width: 1280, height: 720 },
      cameraSnapshotResolution: 'native',
      liveResolution: { width: 1280, height: 720 },
      snapshotResolution: 'native',
    });
    expect(defaults.proactive).toEqual({
      enabled: true,
      monitor: { sessionRecycleEvals: 60 },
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
      audio: { windowSizeSec: 60, minEvalDurationSec: 0 },
    });
    expect(defaults.backends).toEqual([
      {
        name: 'qwen-code',
        kind: 'qwen-code',
        baseUrl: 'http://127.0.0.1:4170',
        isDefault: true,
      },
    ]);
    expect(defaults.port).toBe(0);
  });

  // 【補足】リアルタイム音声モデルの API キーがどこにもない場合、起動時点で即エラーにする（fail fast）。
  // メッセージに環境変数名 DASHSCOPE_API_KEY と config.json のパスが含まれ、ユーザーが設定場所を分かることを確認する。
  it('fails fast when no realtime API key is configured anywhere', async () => {
    const dataDir = await temporaryDataDir();
    const message = thrownMessage(() =>
      loadConfig({ QWEN_LIVE_DATA_DIR: dataDir }),
    );
    expect(message).toContain('DASHSCOPE_API_KEY');
    expect(message).toContain(join(dataDir, 'config.json'));
  });

  it('surfaces non-ENOENT config read errors naming the path', async () => {
    // A config.json that is a DIRECTORY yields EISDIR on read — the
    // portable stand-in for an unreadable file (chmod-based denial is
    // unreliable when the suite runs as root). This must NOT be swallowed
    // as "no config file".
    //
    // 日本語
    // config.json が「ディレクトリ」だと読み込みで EISDIR になる。これは読めないファイルを作る移植性の高い代用手段
    // （chmod で権限を外す方法は、テストを root で実行すると効かないので当てにならない）。
    // このエラーを「設定ファイルなし」として握りつぶしてはならない。
    const dataDir = await temporaryDataDir();
    await mkdir(join(dataDir, 'config.json'));

    const message = thrownMessage(() =>
      loadConfig({ QWEN_LIVE_DATA_DIR: dataDir, DASHSCOPE_API_KEY: 'key' }),
    );
    expect(message).toContain(
      `Could not read config file ${join(dataDir, 'config.json')}`,
    );
  });

  // 【補足】Windows のメモ帳などが先頭に付ける BOM（\uFEFF）付きの JSON でも正しく読めることを確認する。
  // JSON.parse は BOM があると構文エラーになるため、loadConfig() 側で除去している。
  it('parses a config file saved with a UTF-8 BOM', async () => {
    const dataDir = await temporaryDataDir();
    await writeFile(
      join(dataDir, 'config.json'),
      '\uFEFF' + JSON.stringify({ realtimeApiKey: 'bom-key', port: 4173 }),
    );

    const config = loadConfig({ QWEN_LIVE_DATA_DIR: dataDir });
    expect(config.realtime.apiKey).toBe('bom-key');
    expect(config.port).toBe(4173);
  });

  // 【補足】config.json の port が真偽値・配列・オブジェクトの場合、0（自動割り当て）に黙って戻さずエラーにする。
  // 誤設定のまま別のポートで起動してしまうのを防ぐため。
  it('rejects wrong-typed file port values instead of defaulting to 0', async () => {
    for (const port of [true, [4171], { value: 4171 }]) {
      const dataDir = await dataDirWithConfig({ realtimeApiKey: 'k', port });
      const message = thrownMessage(() =>
        loadConfig({ QWEN_LIVE_DATA_DIR: dataDir }),
      );
      expect(message).toContain(`Invalid "port" in`);
      expect(message).toContain(JSON.stringify(port));
    }
  });

  // 【補足】不正なポートが config.json 由来なら、エラーメッセージは config.json のパスを名指しし、
  // 環境変数名 QWEN_LIVE_PORT を出さない（ユーザーが直す場所を間違えないため）。次のテストはその逆。
  it('names config.json, not QWEN_LIVE_PORT, for a file-sourced bad port', async () => {
    const dataDir = await dataDirWithConfig({
      realtimeApiKey: 'k',
      port: 'abc',
    });
    const message = thrownMessage(() =>
      loadConfig({ QWEN_LIVE_DATA_DIR: dataDir }),
    );
    expect(message).toContain(
      `Invalid "port" in ${join(dataDir, 'config.json')}: "abc"`,
    );
    expect(message).not.toContain('QWEN_LIVE_PORT');
  });

  // 【補足】環境変数由来の不正なポート（範囲外の 70000）では QWEN_LIVE_PORT を名指しする。
  it('names QWEN_LIVE_PORT for an env-sourced bad port', async () => {
    const dataDir = await dataDirWithConfig({ realtimeApiKey: 'k' });
    expect(() =>
      loadConfig({ QWEN_LIVE_DATA_DIR: dataDir, QWEN_LIVE_PORT: '70000' }),
    ).toThrow('Invalid QWEN_LIVE_PORT: 70000');
  });

  // 【補足】映像入力のフレームレート fps は範囲（0.1〜10）と型をチェックされる。
  // config.json 由来と環境変数由来（'Infinity'）のどちらも拒否されることを確認する。
  it('rejects invalid visual frame rates from file and environment', async () => {
    for (const fps of [0, -1, 11, true, 'fast']) {
      const dataDir = await dataDirWithConfig({
        realtimeApiKey: 'k',
        visualInput: { fps },
      });
      expect(() => loadConfig({ QWEN_LIVE_DATA_DIR: dataDir })).toThrow(
        `Invalid "visualInput.fps" in ${join(dataDir, 'config.json')}`,
      );
    }

    const dataDir = await dataDirWithConfig({ realtimeApiKey: 'k' });
    expect(() =>
      loadConfig({
        QWEN_LIVE_DATA_DIR: dataDir,
        QWEN_LIVE_VISUAL_FPS: 'Infinity',
      }),
    ).toThrow('Invalid QWEN_LIVE_VISUAL_FPS');
  });

  // 【補足】解像度の検証: 0・小数・大きすぎる幅、liveResolution での 'native'（ライブ配信では不可）や未知の文字列を拒否する。
  // 環境変数でも、カメラ解像度の 'native'、上限超えのスナップショット解像度、未知の映像モードを拒否する。
  it('rejects invalid visual modes and resolutions', async () => {
    for (const liveResolution of [
      { width: 0, height: 720 },
      { width: 1280.5, height: 720 },
      { width: 4000, height: 720 },
      'native',
      'wide',
    ]) {
      const dataDir = await dataDirWithConfig({
        realtimeApiKey: 'k',
        visualInput: { liveResolution },
      });
      expect(() => loadConfig({ QWEN_LIVE_DATA_DIR: dataDir })).toThrow(
        `Invalid "visualInput.liveResolution" in ${join(dataDir, 'config.json')}`,
      );
    }

    const dataDir = await dataDirWithConfig({ realtimeApiKey: 'k' });
    expect(() =>
      loadConfig({
        QWEN_LIVE_DATA_DIR: dataDir,
        QWEN_LIVE_CAMERA_RESOLUTION: 'native',
      }),
    ).toThrow('Invalid QWEN_LIVE_CAMERA_RESOLUTION');
    expect(() =>
      loadConfig({
        QWEN_LIVE_DATA_DIR: dataDir,
        QWEN_LIVE_VISUAL_SNAPSHOT_RESOLUTION: '9000x5000',
      }),
    ).toThrow('Invalid QWEN_LIVE_VISUAL_SNAPSHOT_RESOLUTION');
    expect(() =>
      loadConfig({
        QWEN_LIVE_DATA_DIR: dataDir,
        QWEN_LIVE_VISUAL_MODE: 'automatic',
      }),
    ).toThrow('Invalid visual input mode');
  });

  // 【補足】カメラのスナップショット解像度（cameraSnapshotResolution）は、旧来の画面用設定
  // snapshotResolution とは独立して既定値 'native' になることを確認する。
  // 逆にカメラ側の環境変数が画面側の設定を変えないこと、不正な値（上限超え・'720p'・高さ 0・
  // 最小サイズ未満の 160x119・height 欠落）を拒否することも確認する。
  it('defaults camera snapshots independently of legacy screen settings and validates overrides', async () => {
    const dataDir = await dataDirWithConfig({
      realtimeApiKey: 'k',
      visualInput: { snapshotResolution: { width: 1024, height: 768 } },
    });
    expect(
      loadConfig({ QWEN_LIVE_DATA_DIR: dataDir }).visualInput
        .cameraSnapshotResolution,
    ).toBe('native');
    expect(
      loadConfig({
        QWEN_LIVE_DATA_DIR: dataDir,
        QWEN_LIVE_CAMERA_SNAPSHOT_RESOLUTION: 'native',
      }).visualInput.snapshotResolution,
    ).toEqual({ width: 1024, height: 768 });
    for (const resolution of ['9000x5000', '720p', '1280x0', '160x119']) {
      expect(() =>
        loadConfig({
          QWEN_LIVE_DATA_DIR: dataDir,
          QWEN_LIVE_CAMERA_SNAPSHOT_RESOLUTION: resolution,
        }),
      ).toThrow('Invalid QWEN_LIVE_CAMERA_SNAPSHOT_RESOLUTION');
    }
    const invalidFile = await dataDirWithConfig({
      realtimeApiKey: 'k',
      visualInput: { cameraSnapshotResolution: { width: 1280 } },
    });
    expect(() => loadConfig({ QWEN_LIVE_DATA_DIR: invalidFile })).toThrow(
      'Invalid "visualInput.cameraSnapshotResolution"',
    );
  });

  // 【補足】proactive（AI が自発的に話しかける機能）の設定は既定値と深いマージ（deep merge）をされ、
  // config.json で指定した入れ子の値がすべて反映されることを確認する。
  // さらに環境変数 QWEN_LIVE_PROACTIVE_ENABLED（'1' / 'false'）が enabled を上書きできることを確認する。
  it('deep-merges proactive settings and lets the environment override enabled', async () => {
    const dataDir = await dataDirWithConfig({
      realtimeApiKey: 'k',
      proactive: {
        enabled: false,
        monitor: { sessionRecycleEvals: 120 },
        scheduler: {
          evalIntervalSec: 0.5,
          maxConcurrentTasks: 8,
          maxFailuresPerTask: 9,
          repeat: {
            cooldownSec: 4,
            maxWaitTtsSec: 45,
            clearBufferOnResume: false,
          },
        },
        vision: {
          fps: 2,
          windowSizeSec: 15,
          minEvalDurationSec: 5,
        },
        audio: { windowSizeSec: 90, minEvalDurationSec: 10 },
      },
    });

    expect(loadConfig({ QWEN_LIVE_DATA_DIR: dataDir }).proactive).toEqual({
      enabled: false,
      monitor: { sessionRecycleEvals: 120 },
      scheduler: {
        evalIntervalSec: 0.5,
        maxConcurrentTasks: 8,
        maxFailuresPerTask: 9,
        repeat: {
          cooldownSec: 4,
          maxWaitTtsSec: 45,
          clearBufferOnResume: false,
        },
      },
      vision: {
        fps: 2,
        windowSizeSec: 15,
        minEvalDurationSec: 5,
      },
      audio: { windowSizeSec: 90, minEvalDurationSec: 10 },
    });
    expect(
      loadConfig({
        QWEN_LIVE_DATA_DIR: dataDir,
        QWEN_LIVE_PROACTIVE_ENABLED: '1',
      }).proactive.enabled,
    ).toBe(true);
    expect(
      loadConfig({
        QWEN_LIVE_DATA_DIR: dataDir,
        QWEN_LIVE_PROACTIVE_ENABLED: 'false',
      }).proactive.enabled,
    ).toBe(false);
  });

  // 【補足】proactive やその子（monitor / scheduler / repeat / vision / audio）がオブジェクトでない場合、
  // そのキーのパスを含むエラーになること、未知のキー（typo）も拒否されることを表形式のケースで確認する。
  it('rejects malformed proactive objects and unknown settings', async () => {
    const cases: Array<[unknown, string]> = [
      [false, 'proactive'],
      [{ monitor: [] }, 'proactive.monitor'],
      [{ scheduler: 'often' }, 'proactive.scheduler'],
      [{ scheduler: { repeat: null } }, 'proactive.scheduler.repeat'],
      [{ vision: [] }, 'proactive.vision'],
      [{ audio: true }, 'proactive.audio'],
      [{ scheduler: { typo: 1 } }, 'unknown key(s): "typo"'],
    ];
    for (const [proactive, expected] of cases) {
      const dataDir = await dataDirWithConfig({
        realtimeApiKey: 'k',
        proactive,
      });
      expect(() => loadConfig({ QWEN_LIVE_DATA_DIR: dataDir })).toThrow(
        expected,
      );
    }
  });

  // 【補足】真偽値は厳密に検証する: config.json で 'true'（文字列）や 1（数値）は不可。
  // 環境変数は '0' / '1' / 'true' / 'false' のような決まった綴りのみ受け付け、'yes'・'TRUE'・空文字などは拒否する。
  it('strictly validates proactive booleans and the environment switch', async () => {
    for (const proactive of [
      { enabled: 'true' },
      { scheduler: { repeat: { clearBufferOnResume: 1 } } },
    ]) {
      const dataDir = await dataDirWithConfig({
        realtimeApiKey: 'k',
        proactive,
      });
      expect(() => loadConfig({ QWEN_LIVE_DATA_DIR: dataDir })).toThrow(
        'expected a boolean',
      );
    }

    const dataDir = await dataDirWithConfig({ realtimeApiKey: 'k' });
    for (const enabled of ['', 'yes', 'TRUE', '2']) {
      expect(() =>
        loadConfig({
          QWEN_LIVE_DATA_DIR: dataDir,
          QWEN_LIVE_PROACTIVE_ENABLED: enabled,
        }),
      ).toThrow('Invalid QWEN_LIVE_PROACTIVE_ENABLED');
    }
    expect(
      loadConfig({
        QWEN_LIVE_DATA_DIR: dataDir,
        QWEN_LIVE_PROACTIVE_ENABLED: '0',
      }).proactive.enabled,
    ).toBe(false);
    expect(
      loadConfig({
        QWEN_LIVE_DATA_DIR: dataDir,
        QWEN_LIVE_PROACTIVE_ENABLED: 'true',
      }).proactive.enabled,
    ).toBe(true);
  });

  // 【補足】proactive の数値設定について、型違い（文字列 '2'）・整数であるべき値の小数・
  // 下限/上限外（0、負数、1_000_001、86_401 秒 = 1 日超など）を、それぞれのキーパス付きで拒否することを確認する。
  // 1_000_001 の `_` は数値の区切り文字（Java と同じ書き方）。
  it('rejects wrong proactive number types, non-integers, and out-of-range values', async () => {
    const cases: Array<[Record<string, unknown>, string]> = [
      [
        { scheduler: { evalIntervalSec: '2' } },
        'proactive.scheduler.evalIntervalSec',
      ],
      [
        { monitor: { sessionRecycleEvals: 1.5 } },
        'proactive.monitor.sessionRecycleEvals',
      ],
      [
        { scheduler: { maxConcurrentTasks: 0 } },
        'proactive.scheduler.maxConcurrentTasks',
      ],
      [
        { scheduler: { maxFailuresPerTask: 1_000_001 } },
        'proactive.scheduler.maxFailuresPerTask',
      ],
      [
        { scheduler: { repeat: { cooldownSec: -1 } } },
        'proactive.scheduler.repeat.cooldownSec',
      ],
      [
        { scheduler: { repeat: { maxWaitTtsSec: 0 } } },
        'proactive.scheduler.repeat.maxWaitTtsSec',
      ],
      [{ vision: { fps: 61 } }, 'proactive.vision.fps'],
      [{ vision: { windowSizeSec: 0 } }, 'proactive.vision.windowSizeSec'],
      [{ audio: { windowSizeSec: 86_401 } }, 'proactive.audio.windowSizeSec'],
      [
        { audio: { minEvalDurationSec: -0.1 } },
        'proactive.audio.minEvalDurationSec',
      ],
    ];
    for (const [proactive, expected] of cases) {
      const dataDir = await dataDirWithConfig({
        realtimeApiKey: 'k',
        proactive,
      });
      expect(() => loadConfig({ QWEN_LIVE_DATA_DIR: dataDir })).toThrow(
        expected,
      );
    }
  });

  // 【補足】評価を始めるまでの最低蓄積時間 minEvalDurationSec が、メディアを保持する窓幅 windowSizeSec を
  // 超えると永遠に評価できなくなるため、設定時点でエラーにすることを確認する。
  it('rejects proactive warm-up durations longer than their media windows', async () => {
    for (const proactive of [
      { vision: { windowSizeSec: 5, minEvalDurationSec: 6 } },
      { audio: { windowSizeSec: 10, minEvalDurationSec: 11 } },
    ]) {
      const dataDir = await dataDirWithConfig({
        realtimeApiKey: 'k',
        proactive,
      });
      expect(() => loadConfig({ QWEN_LIVE_DATA_DIR: dataDir })).toThrow(
        'must not exceed',
      );
    }
  });

  // 【補足】パス設定の先頭の ~ をホームディレクトリに展開することを確認する（Node.js はシェルと違い ~ を自動展開しない）。
  it('expands a leading ~ in dataDir, defaultCwd, and discoveryDir', async () => {
    const dataDir = await dataDirWithConfig({
      realtimeApiKey: 'k',
      discoveryDir: '~/qwen-live-test-discovery',
    });

    const config = loadConfig({
      QWEN_LIVE_DATA_DIR: dataDir,
      QWEN_LIVE_CWD: '~/qwen-live-test-cwd',
    });
    expect(config.defaultCwd).toBe(join(homedir(), 'qwen-live-test-cwd'));
    expect(config.discoveryDir).toBe(
      join(homedir(), 'qwen-live-test-discovery'),
    );

    // dataDir itself expands too; the missing-key error names the real path.
    // dataDir 自体も展開される。API キー欠落エラーは展開後の実際のパスを示す。
    const message = thrownMessage(() =>
      loadConfig({ QWEN_LIVE_DATA_DIR: '~/qwen-live-test-nonexistent' }),
    );
    expect(message).toContain(
      join(homedir(), 'qwen-live-test-nonexistent', 'config.json'),
    );
  });

  // 【補足】ディスカバリーファイル（daemon.json: Live Host アプリがデーモンを見つけるための情報）の置き場所は
  // 既定で ~/.qwen になることを確認する。データディレクトリ（~/.qwen-live）とは別の、固定の場所である点に注意。
  it('defaults discoveryDir to the stable ~/.qwen base', async () => {
    const dataDir = await dataDirWithConfig({ realtimeApiKey: 'k' });
    const config = loadConfig({ QWEN_LIVE_DATA_DIR: dataDir });
    expect(config.discoveryDir).toBe(join(homedir(), '.qwen'));
  });
});
