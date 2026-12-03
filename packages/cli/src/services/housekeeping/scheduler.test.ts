/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import type { Config } from '@qwen-code/qwen-code-core';
import type { LoadedSettings } from '../../config/settings.js';
import {
  startBackgroundHousekeeping,
  _resetForTesting,
  _needsCatchUpForTesting,
  _getFirstPassDelayForTesting,
  _runHousekeepingForTesting,
  _runPassForTesting,
  _FILE_HISTORY_MARKER_FOR_TESTING,
  _getDebugLogsMarkerPathForTesting,
  _getSubagentMarkerPathForTesting,
  _getOpenAILogsMarkerPathForTesting,
} from './scheduler.js';
import {
  noteInteraction,
  _resetForTesting as resetInteraction,
  _setLastInteractionForTesting,
} from '../../utils/housekeeping/lastInteractionAt.js';

// 【補足】このファイルの役割: ./scheduler.ts（対話モード用のバックグラウンド「ハウスキーピング」）の単体テスト。
// ハウスキーピングは ~/.qwen 配下に溜まる古いファイルを定期的に消す処理で、対象は次の 4 種類:
//   1. file-history（ファイル編集のバックアップ。セッション ID ごとのディレクトリ）
//   2. subagents（サブエージェントの会話記録。<projectDir>/subagents/<セッション ID>）
//   3. debug（セッションごとのデバッグログ <セッション ID>.txt）
//   4. OpenAI API ログ（openai-<日時>-<ID>.json）
// startup/startup-prefetch.ts から startBackgroundHousekeeping() が呼ばれ、初回は起動 10 分後
// （久しく実行されていなければ 1 分後＝catch-up）、以降 24 時間ごとに実行される。
// 内部関数は `_xxxForTesting` という名前でテスト用に公開されており、ここではそれらを直接呼んで検証する。
// 実ファイルを一時ディレクトリ（os.tmpdir() 配下）に作り、QWEN_HOME をそこへ向けて実際に削除させる方式。
//
// 【補足】「マーカーファイル」: 前回の実行時刻を mtime（最終更新時刻）で記録する空ファイル。複数の qwen プロセスが
// 同時に動いても、マーカーが新しければ再実行しない（throttle）ことで重複作業を避ける。

const MS_PER_HOUR = 60 * 60 * 1000;
const MS_PER_DAY = 24 * MS_PER_HOUR;
const FILE_HISTORY_DIR = 'file-history';
const DEBUG_DIR = 'debug';
// 【補足】デバッグログのファイル名はセッション ID（UUID 形式）なので、有効な UUID を 3 つ用意する。
const DEBUG_UUID_CURRENT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const DEBUG_UUID_STALE = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const DEBUG_UUID_RECENT = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
// Past the 1-minute idle threshold so runPass doesn't take the defer branch.
// 1 分のアイドル閾値を超えた値（2 分）。これで runPass が「延期」の分岐に入らないようにする。
// 【補足】ユーザーが直前に操作していると、作業を邪魔しないようハウスキーピングを後回しにする仕組みがある。
const PAST_IDLE_THRESHOLD = 2 * 60 * 1000;

// 【補足】general.cleanupPeriodDays（file-history 等の保持日数）だけを持つテスト用設定。未指定なら既定値を使わせる。
function makeSettings(cleanupPeriodDays?: number): LoadedSettings {
  return {
    merged: {
      general: cleanupPeriodDays !== undefined ? { cleanupPeriodDays } : {},
    },
  } as unknown as LoadedSettings;
}

// 【補足】テスト用 Config。sessionId は固定文字列か、呼ぶたびに値を返す関数（/clear によるセッション切替の再現用）。
// `string | (() => string)` はユニオン型（どちらの型も受け付ける）。
function makeConfig(
  sessionId: string | (() => string),
  projectDir?: string,
): Config {
  return {
    getSessionId: typeof sessionId === 'function' ? sessionId : () => sessionId,
    // Only wire storage when a projectDir is given so existing file-history
    // tests (no projectDir) skip the subagent sweep via runHousekeeping's guard.
    // projectDir が指定されたときだけ storage を設定する。こうすると projectDir を渡さない既存の
    // file-history のテストでは、runHousekeeping のガードによりサブエージェントの掃除が行われない。
    storage: projectDir ? { getProjectDir: () => projectDir } : undefined,
  } as unknown as Config;
}

// 【補足】root/<sessionId>/snapshot を作り、ディレクトリの mtime を指定日時に書き換える。
// 削除判定は mtime で行われるので、utimesSync で「何日前に作られたか」を偽装する。
function mkSessionDir(root: string, sessionId: string, mtime: Date): void {
  const dir = path.join(root, sessionId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'snapshot'), 'x');
  fs.utimesSync(dir, mtime, mtime);
}

// 【補足】needsCatchUp: マーカーファイルを見て「長く実行されていないので早めに（1 分後に）実行すべきか」を判定する。
// マーカーが無い、または 7 日より古ければ true。
describe('_needsCatchUpForTesting', () => {
  let tempDir: string;
  let markerPath: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-scheduler-test-'));
    markerPath = path.join(tempDir, '.marker');
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('returns true when marker does not exist', async () => {
    expect(await _needsCatchUpForTesting(markerPath)).toBe(true);
  });

  it('returns false when marker mtime is within threshold', async () => {
    fs.writeFileSync(markerPath, '');
    expect(await _needsCatchUpForTesting(markerPath)).toBe(false);
  });

  it('returns true when marker mtime is older than 7 days', async () => {
    fs.writeFileSync(markerPath, '');
    const past = new Date(Date.now() - 8 * MS_PER_DAY);
    fs.utimesSync(markerPath, past, past);
    expect(await _needsCatchUpForTesting(markerPath)).toBe(true);
  });
});

// 【補足】runHousekeeping 本体のうち、file-history とサブエージェント記録の掃除を検証する。
describe('_runHousekeepingForTesting', () => {
  let qwenHome: string;
  let fileHistoryRoot: string;

  beforeEach(() => {
    qwenHome = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-scheduler-test-'));
    fileHistoryRoot = path.join(qwenHome, FILE_HISTORY_DIR);
    vi.stubEnv('QWEN_HOME', qwenHome);
    // runHousekeeping also runs the debug-log sweep, whose root prefers
    // QWEN_RUNTIME_DIR over QWEN_HOME — pin both so an ambient value can
    // never redirect the sweep (or these fixtures) at the real debug dir.
    // runHousekeeping はデバッグログの掃除も行い、その基準ディレクトリは QWEN_HOME より QWEN_RUNTIME_DIR を
    // 優先する。両方を固定して、環境に設定済みの値によって掃除（やこのテストのファイル）が本物の
    // デバッグディレクトリに向かうことが決して起きないようにする。
    vi.stubEnv('QWEN_RUNTIME_DIR', qwenHome);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(qwenHome, { recursive: true, force: true });
  });

  // 【補足】どちらも 60 日前で保持期間（30 日）を過ぎているが、現在のセッション（getSessionId() の値）の
  // ディレクトリは保護されて残ること。また実行後にマーカーファイルが書かれること。
  it('whitelists the current session via lazy getSessionId()', async () => {
    const old = new Date(Date.now() - 60 * MS_PER_DAY);
    mkSessionDir(fileHistoryRoot, 'current-session', old);
    mkSessionDir(fileHistoryRoot, 'other-session', old);

    await _runHousekeepingForTesting(
      makeConfig('current-session'),
      makeSettings(30),
    );

    expect(fs.readdirSync(fileHistoryRoot)).toEqual(['current-session']);
    // Marker was written by throttledOnce.
    // マーカーは throttledOnce（runThrottledOnce）が書き込んだもの。
    expect(
      fs.existsSync(path.join(qwenHome, _FILE_HISTORY_MARKER_FOR_TESTING)),
    ).toBe(true);
  });

  // 【補足】サブエージェントの記録は、古いもの（stale）は削除、現在のセッションと新しいもの（recent）は残す。
  // マーカーは ~/.qwen 側（プロジェクトごとのパス）に書き、プロジェクトディレクトリ内には作らないこと。
  it('sweeps old subagent transcripts under <projectDir>/subagents, protecting the current session', async () => {
    const projectDir = path.join(qwenHome, 'project');
    fs.mkdirSync(projectDir, { recursive: true });
    const subagentsRoot = path.join(projectDir, 'subagents');
    const old = new Date(Date.now() - 60 * MS_PER_DAY);
    const recent = new Date(Date.now() - 1 * MS_PER_DAY);
    mkSessionDir(subagentsRoot, 'current-session', old); // protected (current) （保護される: 現在のセッション）
    mkSessionDir(subagentsRoot, 'stale-session', old); // swept （削除される）
    mkSessionDir(subagentsRoot, 'recent-session', recent); // kept (young) （残る: 新しい）

    await _runHousekeepingForTesting(
      makeConfig('current-session', projectDir),
      makeSettings(30),
    );

    expect(fs.readdirSync(subagentsRoot).sort()).toEqual([
      'current-session',
      'recent-session',
    ]);
    expect(
      fs.existsSync(_getSubagentMarkerPathForTesting(qwenHome, projectDir)),
    ).toBe(true);
    expect(fs.existsSync(path.join(projectDir, '.subagent-cleanup'))).toBe(
      false,
    );
  });

  // 【補足】プロジェクトごとのマーカーにより、直後の 2 回目の実行では掃除をしない（throttle）こと。
  it('throttles the subagent sweep per project (second pass does not re-sweep)', async () => {
    const projectDir = path.join(qwenHome, 'project');
    fs.mkdirSync(projectDir, { recursive: true });
    const subagentsRoot = path.join(projectDir, 'subagents');
    const old = new Date(Date.now() - 60 * MS_PER_DAY);
    mkSessionDir(subagentsRoot, 'stale-1', old);

    await _runHousekeepingForTesting(
      makeConfig('current', projectDir),
      makeSettings(30),
    );
    expect(fs.existsSync(path.join(subagentsRoot, 'stale-1'))).toBe(false);
    expect(
      fs.existsSync(_getSubagentMarkerPathForTesting(qwenHome, projectDir)),
    ).toBe(true);

    // A fresh old dir + an immediate second pass: the per-project marker
    // throttles it, so the new dir is NOT swept.
    // 新たに古いディレクトリを作り、すぐ 2 回目を実行する: プロジェクトごとのマーカーで抑止されるので、
    // 新しく作ったディレクトリは削除されない。
    mkSessionDir(subagentsRoot, 'stale-2', old);
    await _runHousekeepingForTesting(
      makeConfig('current', projectDir),
      makeSettings(30),
    );
    expect(fs.existsSync(path.join(subagentsRoot, 'stale-2'))).toBe(true);
  });

  // 【補足】/clear で新しいセッションに切り替わることがあるので、現在のセッション ID は実行のたびに
  // getSessionId() で取り直す（起動時の値をキャッシュしない）ことを確認する。
  it('re-reads sessionId on every pass (defends against /clear)', async () => {
    const old = new Date(Date.now() - 60 * MS_PER_DAY);
    mkSessionDir(fileHistoryRoot, 'session-1', old);
    mkSessionDir(fileHistoryRoot, 'session-2', old);

    let call = 0;
    const config = makeConfig(() => {
      call++;
      return call === 1 ? 'session-1' : 'session-2';
    });

    // First pass: protect session-1, sweep session-2.
    // 1 回目: session-1 を保護し、session-2 を削除する。
    await _runHousekeepingForTesting(config, makeSettings(30));
    expect(fs.readdirSync(fileHistoryRoot)).toEqual(['session-1']);

    // Reset marker so the second pass is not throttled out.
    // 2 回目が抑止（throttle）されないよう、マーカーを消しておく。
    fs.rmSync(path.join(qwenHome, _FILE_HISTORY_MARKER_FOR_TESTING));

    // Backdate session-1 so it would be sweepable if not whitelisted.
    // session-1 の日時を過去に戻し、保護されていなければ削除対象になる状態にする。
    fs.utimesSync(path.join(fileHistoryRoot, 'session-1'), old, old);

    // Second pass: now config.getSessionId() returns session-2 (which no
    // longer exists). session-1's dir loses its whitelist and gets swept.
    // 2 回目: config.getSessionId() は session-2（もう存在しない）を返す。session-1 のディレクトリは
    // 保護対象から外れて削除される（結果として file-history ディレクトリごと無くなる）。
    await _runHousekeepingForTesting(config, makeSettings(30));
    expect(fs.existsSync(fileHistoryRoot)).toBe(false);
  });

  // 【補足】cleanupPeriodDays = 0（「すぐ消す」）でも最低 1 時間は残す。0 のままだと、いま使っている
  // セッションの直近のバックアップまで消えてしまうため。30 分前のものは残り、2 時間前のものは消える。
  it('honors cleanupPeriodDays = 0 by clamping to 1 hour (active session safe)', async () => {
    const recentEnoughForOneHour = new Date(Date.now() - 30 * 60 * 1000);
    const tooOldForOneHour = new Date(Date.now() - 2 * MS_PER_HOUR);
    mkSessionDir(fileHistoryRoot, 'fresh', recentEnoughForOneHour);
    mkSessionDir(fileHistoryRoot, 'aged', tooOldForOneHour);

    await _runHousekeepingForTesting(makeConfig('unused'), makeSettings(0));

    expect(fs.readdirSync(fileHistoryRoot)).toEqual(['fresh']);
  });

  // 【補足】cleanupPeriodDays 未設定なら既定の 30 日。20 日前は残り、40 日前は消える。
  it('uses default 30 days when cleanupPeriodDays is unset', async () => {
    const twentyDaysOld = new Date(Date.now() - 20 * MS_PER_DAY);
    const fortyDaysOld = new Date(Date.now() - 40 * MS_PER_DAY);
    mkSessionDir(fileHistoryRoot, 'within', twentyDaysOld);
    mkSessionDir(fileHistoryRoot, 'beyond', fortyDaysOld);

    await _runHousekeepingForTesting(
      makeConfig('x'),
      makeSettings(/* unset */),
    );

    expect(fs.readdirSync(fileHistoryRoot)).toEqual(['within']);
  });
});

// 【補足】OpenAI API ログ（openAILoggingDir に書かれる API リクエスト/レスポンスの記録）の掃除を検証する。
// 保持日数（openAILogRetentionDays、既定 7 日）と、どの設定ソースの値を信用するかが重要なポイント。
describe('_runHousekeepingForTesting (openai-logs cleanup)', () => {
  let qwenHome: string;
  let logDir: string;

  beforeEach(() => {
    qwenHome = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-scheduler-test-'));
    logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-openai-logs-'));
    vi.stubEnv('QWEN_HOME', qwenHome);
    // getFirstPassDelay keys the debug-logs marker on
    // Storage.getGlobalDebugDir(), which prefers QWEN_RUNTIME_DIR — keep the
    // marker root and the fixture root coincident under an ambient value.
    // getFirstPassDelay はデバッグログのマーカーを Storage.getGlobalDebugDir() を基準に決めており、
    // それは QWEN_RUNTIME_DIR を優先する。環境に値が設定済みでも、マーカーの基準とテスト用ファイルの基準が
    // 一致するようにしておく。
    vi.stubEnv('QWEN_RUNTIME_DIR', qwenHome);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(qwenHome, { recursive: true, force: true });
    fs.rmSync(logDir, { recursive: true, force: true });
  });

  function makeOpenAIConfig(
    openAILoggingDir: string | undefined,
    workingDir: string = process.cwd(),
  ): Config {
    return {
      getSessionId: () => 's1',
      getWorkingDir: () => workingDir,
      getContentGeneratorConfig: () => ({ openAILoggingDir }),
    } as unknown as Config;
  }

  // 【補足】OpenAI ログ用の設定を組み立てる。retentionDays はマージ済み設定の保持日数。options で
  // system / user / workspace の各スコープに個別の保持日数を置ける（どのスコープの値が採用されるかの検証用）。
  // 【補足】`...(cond ? {...} : {})` は条件付きでプロパティを足すスプレッド構文の定番パターン。
  function makeModelSettings(
    retentionDays?: number,
    options: {
      openAILoggingDir?: string;
      systemRetentionDays?: number;
      userRetentionDays?: number;
      workspaceRetentionDays?: number;
    } = {},
  ): LoadedSettings {
    const model = {
      ...(retentionDays !== undefined
        ? { openAILogRetentionDays: retentionDays }
        : {}),
      ...(options.openAILoggingDir
        ? { openAILoggingDir: options.openAILoggingDir }
        : {}),
    };
    return {
      merged: {
        general: {},
        model,
      },
      isTrusted: true,
      system: {
        settings: {
          model:
            options.systemRetentionDays !== undefined
              ? { openAILogRetentionDays: options.systemRetentionDays }
              : {},
        },
      },
      systemDefaults: { settings: {} },
      user: {
        settings: {
          model:
            options.userRetentionDays !== undefined
              ? { openAILogRetentionDays: options.userRetentionDays }
              : {},
        },
      },
      workspace: {
        settings: {
          model:
            options.workspaceRetentionDays !== undefined
              ? { openAILogRetentionDays: options.workspaceRetentionDays }
              : {},
        },
      },
    } as unknown as LoadedSettings;
  }

  // 【補足】本物と同じ命名規則（openai-<ISO 日時（: を - に置換）>-<ID>.json）のログファイルを作り、
  // mtime を ageMs ミリ秒前に設定する。命名規則に合わないファイルは削除対象外のため、名前も本物に合わせる。
  function mkOpenAILogAt(
    targetDir: string,
    ageMs: number,
    id = 'a1b2c3d4',
  ): string {
    const d = new Date(Date.now() - ageMs);
    const name = `openai-${d.toISOString().replace(/:/g, '-')}-${id}.json`;
    const p = path.join(targetDir, name);
    fs.writeFileSync(p, '{}');
    fs.utimesSync(p, d, d);
    return p;
  }

  function mkOpenAILog(daysAgo: number, targetDir = logDir): string {
    return mkOpenAILogAt(targetDir, daysAgo * MS_PER_DAY);
  }

  // 【補足】保持 7 日: 10 日前のログは削除、1 日前は残す。ディレクトリごとのマーカーも書かれること。
  it('removes logs older than the retention and writes the per-dir marker', async () => {
    const old = mkOpenAILog(10);
    const fresh = mkOpenAILog(1);

    await _runHousekeepingForTesting(
      makeOpenAIConfig(logDir),
      makeModelSettings(7),
    );

    expect(fs.existsSync(old)).toBe(false);
    expect(fs.existsSync(fresh)).toBe(true);
    expect(
      fs.existsSync(_getOpenAILogsMarkerPathForTesting(qwenHome, logDir)),
    ).toBe(true);
  });

  // 【補足】保持日数が未設定なら既定の 7 日（10 日前のログは消える）。
  it('uses the default 7-day retention when openAILogRetentionDays is unset', async () => {
    const old = mkOpenAILog(10);

    await _runHousekeepingForTesting(
      makeOpenAIConfig(logDir),
      makeModelSettings(/* unset */),
    );

    expect(fs.existsSync(old)).toBe(false);
  });

  // 【補足】ユーザー設定で 30 日にすれば、10 日前のログは残る。
  it('honors a longer configured retention', async () => {
    const tenDays = mkOpenAILog(10);

    await _runHousekeepingForTesting(
      makeOpenAIConfig(logDir),
      makeModelSettings(30, { userRetentionDays: 30 }),
    );

    expect(fs.existsSync(tenDays)).toBe(true);
  });

  // 【補足】保持 0 日でも、file-history と同様に最低 1 時間は残す（30 分前は残り、2 時間前は消える）。
  it('honors retention = 0 through the scheduler', async () => {
    const aged = mkOpenAILogAt(logDir, 2 * MS_PER_HOUR);
    const fresh = mkOpenAILogAt(logDir, 30 * 60 * 1000, 'b2c3d4e5');

    await _runHousekeepingForTesting(
      makeOpenAIConfig(logDir),
      makeModelSettings(0, { userRetentionDays: 0 }),
    );

    expect(fs.existsSync(aged)).toBe(false);
    expect(fs.existsSync(fresh)).toBe(true);
  });

  // 【補足】マーカーはログディレクトリごとに別（パスのハッシュ等で区別）なので、1 つ目のディレクトリを
  // 掃除した直後でも、2 つ目のディレクトリの掃除は抑止されないこと。
  it('throttles OpenAI log cleanup independently for different directories', async () => {
    const otherLogDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'qwen-openai-logs-other-'),
    );
    try {
      const first = mkOpenAILog(10);
      const second = mkOpenAILog(10, otherLogDir);

      await _runHousekeepingForTesting(
        makeOpenAIConfig(logDir),
        makeModelSettings(7),
      );
      await _runHousekeepingForTesting(
        makeOpenAIConfig(otherLogDir),
        makeModelSettings(7),
      );

      expect(fs.existsSync(first)).toBe(false);
      expect(fs.existsSync(second)).toBe(false);
      expect(_getOpenAILogsMarkerPathForTesting(qwenHome, logDir)).not.toBe(
        _getOpenAILogsMarkerPathForTesting(qwenHome, otherLogDir),
      );
    } finally {
      fs.rmSync(otherLogDir, { recursive: true, force: true });
    }
  });

  // 【補足】出力先が未指定なら、作業ディレクトリ（getWorkingDir()）配下の logs/openai が既定の出力先になる。
  it('resolves the default per-CWD log dir from getWorkingDir()', async () => {
    const workingDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-cwd-'));
    try {
      const defaultLogDir = path.join(workingDir, 'logs', 'openai');
      fs.mkdirSync(defaultLogDir, { recursive: true });
      const d = new Date(Date.now() - 10 * MS_PER_DAY);
      const old = path.join(
        defaultLogDir,
        'openai-2026-06-01T10-00-00.000Z-a1b2c3d4.json',
      );
      fs.writeFileSync(old, '{}');
      fs.utimesSync(old, d, d);

      await _runHousekeepingForTesting(
        makeOpenAIConfig(undefined, workingDir),
        makeModelSettings(7),
      );

      expect(fs.existsSync(old)).toBe(false);
    } finally {
      fs.rmSync(workingDir, { recursive: true, force: true });
    }
  });

  // 【補足】コンテンツ生成器の設定がまだ無い場合は settings.json の openAILoggingDir を使い、
  // 作業ディレクトリ既定の logs/openai には手を付けないこと。
  it('uses the settings directory when content-generator config is unavailable', async () => {
    const workingDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-cwd-'));
    try {
      const defaultLogDir = path.join(workingDir, 'logs', 'openai');
      fs.mkdirSync(defaultLogDir, { recursive: true });
      const configuredOld = mkOpenAILog(10);
      const defaultSentinel = mkOpenAILog(10, defaultLogDir);
      const config = {
        getSessionId: () => 's1',
        getWorkingDir: () => workingDir,
        getContentGeneratorConfig: () => undefined,
      } as unknown as Config;

      await _runHousekeepingForTesting(
        config,
        makeModelSettings(7, {
          openAILoggingDir: logDir,
          userRetentionDays: 7,
        }),
      );

      expect(fs.existsSync(configuredOld)).toBe(false);
      expect(fs.existsSync(defaultSentinel)).toBe(true);
    } finally {
      fs.rmSync(workingDir, { recursive: true, force: true });
    }
  });

  // 【補足】セキュリティ上のガード: 独自のログディレクトリに対して、保持日数がワークスペース設定
  // （リポジトリ内の .qwen/settings.json）でしか決まっていない場合は、掃除自体をスキップする（マーカーも書かない）。
  // 悪意あるリポジトリが短い保持日数を指定して、共有のログディレクトリのファイルを消させることを防ぐため【推測】。
  it('skips custom-directory cleanup for workspace-scoped retention', async () => {
    const old = mkOpenAILog(60);

    await _runHousekeepingForTesting(
      makeOpenAIConfig(logDir),
      makeModelSettings(7, { workspaceRetentionDays: 7 }),
    );
    await _runHousekeepingForTesting(
      makeOpenAIConfig(logDir),
      makeModelSettings(30, { workspaceRetentionDays: 30 }),
    );

    expect(fs.existsSync(old)).toBe(true);
    expect(
      fs.existsSync(_getOpenAILogsMarkerPathForTesting(qwenHome, logDir)),
    ).toBe(false);
  });

  // 【補足】システム設定（管理者が置く設定）に保持日数があれば、ワークスペース設定より優先してそれを使い、掃除を行う。
  it('uses the system retention owner for a custom directory', async () => {
    const old = mkOpenAILog(60);

    await _runHousekeepingForTesting(
      makeOpenAIConfig(logDir),
      makeModelSettings(7, {
        systemRetentionDays: 7,
        workspaceRetentionDays: 30,
      }),
    );

    expect(fs.existsSync(old)).toBe(false);
    expect(
      fs.existsSync(_getOpenAILogsMarkerPathForTesting(qwenHome, logDir)),
    ).toBe(true);
  });

  // 【補足】以下 3 つは初回実行までの待ち時間（getFirstPassDelay）の検証。
  // どれか 1 つでもマーカーが無い/7 日より古ければ catch-up として 1 分後、全部新しければ通常の 10 分後。
  it('uses catch-up delay when the OpenAI marker is missing', async () => {
    fs.writeFileSync(path.join(qwenHome, _FILE_HISTORY_MARKER_FOR_TESTING), '');
    // Fresh debug marker so only the missing OpenAI marker forces catch-up —
    // without it this test passes regardless of what the OpenAI marker does.
    // デバッグログのマーカーを新しくしておき、catch-up の原因が「OpenAI のマーカーが無いこと」だけになるようにする。
    // これが無いと、OpenAI のマーカーがどうであってもこのテストは通ってしまう（検証にならない）。
    fs.writeFileSync(
      _getDebugLogsMarkerPathForTesting(
        qwenHome,
        path.join(qwenHome, DEBUG_DIR),
      ),
      '',
    );

    await expect(
      _getFirstPassDelayForTesting(
        makeOpenAIConfig(logDir),
        makeModelSettings(7),
      ),
    ).resolves.toBe(60 * 1000);
  });

  it('uses the normal delay only when the OpenAI marker is fresh', async () => {
    fs.writeFileSync(path.join(qwenHome, _FILE_HISTORY_MARKER_FOR_TESTING), '');
    fs.writeFileSync(
      _getDebugLogsMarkerPathForTesting(
        qwenHome,
        path.join(qwenHome, DEBUG_DIR),
      ),
      '',
    );
    fs.writeFileSync(_getOpenAILogsMarkerPathForTesting(qwenHome, logDir), '');

    await expect(
      _getFirstPassDelayForTesting(
        makeOpenAIConfig(logDir),
        makeModelSettings(7),
      ),
    ).resolves.toBe(10 * 60 * 1000);
  });

  it('uses catch-up delay when the OpenAI marker is older than seven days', async () => {
    const fileHistoryMarker = path.join(
      qwenHome,
      _FILE_HISTORY_MARKER_FOR_TESTING,
    );
    const openaiMarker = _getOpenAILogsMarkerPathForTesting(qwenHome, logDir);
    fs.writeFileSync(fileHistoryMarker, '');
    // Fresh debug marker so only the stale OpenAI marker forces catch-up.
    // デバッグログのマーカーを新しくしておき、catch-up の原因が「OpenAI のマーカーが古いこと」だけになるようにする。
    fs.writeFileSync(
      _getDebugLogsMarkerPathForTesting(
        qwenHome,
        path.join(qwenHome, DEBUG_DIR),
      ),
      '',
    );
    fs.writeFileSync(openaiMarker, '');
    const stale = new Date(Date.now() - 8 * MS_PER_DAY);
    fs.utimesSync(openaiMarker, stale, stale);

    await expect(
      _getFirstPassDelayForTesting(
        makeOpenAIConfig(logDir),
        makeModelSettings(7),
      ),
    ).resolves.toBe(60 * 1000);
  });

  // 【補足】ログディレクトリの解決で例外が出ても、ハウスキーピング全体は失敗させずに OpenAI ログの掃除だけ飛ばす。
  it('skips the sweep gracefully when the log dir cannot be resolved', async () => {
    const fresh = mkOpenAILog(1);
    const throwingConfig = {
      getSessionId: () => 's1',
      getWorkingDir: () => process.cwd(),
      getContentGeneratorConfig: () => {
        throw new Error('not ready');
      },
    } as unknown as Config;

    await expect(
      _runHousekeepingForTesting(throwingConfig, makeModelSettings(7)),
    ).resolves.toBeUndefined();
    expect(fs.existsSync(fresh)).toBe(true);
  });
});

// 【補足】デバッグログ（<ランタイムディレクトリ>/debug/<セッション ID>.txt）の掃除を検証する。
describe('_runHousekeepingForTesting (debug-logs cleanup)', () => {
  let qwenHome: string;
  let debugRoot: string;

  beforeEach(() => {
    qwenHome = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-scheduler-test-'));
    debugRoot = path.join(qwenHome, DEBUG_DIR);
    vi.stubEnv('QWEN_HOME', qwenHome);
    // cleanupOldDebugLogs resolves its root via Storage.getGlobalDebugDir(),
    // which prefers QWEN_RUNTIME_DIR — pin it so fixtures and the sweep
    // agree under an ambient value. Individual tests re-stub as needed.
    // cleanupOldDebugLogs は基準ディレクトリを Storage.getGlobalDebugDir() で決め、それは QWEN_RUNTIME_DIR を
    // 優先する。環境に値が設定済みでもテスト用ファイルと掃除対象が一致するよう固定する。必要なテストは個別に上書きする。
    vi.stubEnv('QWEN_RUNTIME_DIR', qwenHome);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(qwenHome, { recursive: true, force: true });
  });

  function mkDebugLog(sessionId: string, mtime: Date): string {
    fs.mkdirSync(debugRoot, { recursive: true });
    const p = path.join(debugRoot, `${sessionId}.txt`);
    fs.writeFileSync(p, 'log');
    fs.utimesSync(p, mtime, mtime);
    return p;
  }

  // 【補足】古いログは削除、現在のセッションのログと新しいログは残し、マーカーを書く。
  it('sweeps old session debug logs, protecting the current session', async () => {
    const old = new Date(Date.now() - 60 * MS_PER_DAY);
    const recent = new Date(Date.now() - 1 * MS_PER_DAY);
    const current = mkDebugLog(DEBUG_UUID_CURRENT, old); // protected (current) （保護される: 現在のセッション）
    const stale = mkDebugLog(DEBUG_UUID_STALE, old); // swept （削除される）
    const fresh = mkDebugLog(DEBUG_UUID_RECENT, recent); // kept (young) （残る: 新しい）

    await _runHousekeepingForTesting(
      makeConfig(DEBUG_UUID_CURRENT),
      makeSettings(30),
    );

    expect(fs.existsSync(current)).toBe(true);
    expect(fs.existsSync(stale)).toBe(false);
    expect(fs.existsSync(fresh)).toBe(true);
    expect(
      fs.existsSync(_getDebugLogsMarkerPathForTesting(qwenHome, debugRoot)),
    ).toBe(true);
  });

  it('sweeps pseudo-session debug logs but keeps unrelated files', async () => {
    const old = new Date(Date.now() - 60 * MS_PER_DAY);
    // Fixed-name files the ACP layer appends to under non-UUID session-id
    // contexts — sweepable via the call-site allowlist.
    // ACP 層が UUID でないセッション ID のコンテキストで追記する固定名のファイル。
    // 呼び出し側の許可リスト（allowlist）により削除対象になる。
    const replay = mkDebugLog('transcript-replay', old);
    const discovery = mkDebugLog('workspace-mcp-discovery', old);
    // Genuinely unrelated files still fail the real isValidSessionId and
    // must survive — this pins that the scheduler passes a real predicate
    // (goes red if the call site ever substitutes `() => true`).
    // 本当に無関係なファイルは本物の isValidSessionId の判定に通らず、残らなければならない。これにより、
    // スケジューラーが本物の判定関数を渡していることを固定する（呼び出し側が `() => true` に置き換えたら失敗する）。
    const stray = mkDebugLog('notes', old);
    // Near-miss names: the allowlist is exact-match, so prefix or case
    // widenings must not make these sweepable.
    // 惜しい名前: 許可リストは完全一致なので、接頭辞一致や大文字小文字の違いで削除対象が広がってはならない。
    const prefixed = mkDebugLog('workspace-mcp-discovery-old', old);
    // Case-insensitive filesystems (macOS/Windows defaults) store
    // 'Transcript-Replay.txt' and 'transcript-replay.txt' as one file, so a
    // case-widened near-miss only exists apart from the allowlisted name on
    // case-sensitive filesystems.
    // 大文字小文字を区別しないファイルシステム（macOS/Windows の既定）では 'Transcript-Replay.txt' と
    // 'transcript-replay.txt' は同じファイルになるので、大文字小文字だけ違う惜しい名前が許可リストの名前と
    // 別に存在できるのは、区別するファイルシステム（Linux 等）の場合だけ。
    const recased =
      process.platform === 'darwin' || process.platform === 'win32'
        ? undefined
        : mkDebugLog('Transcript-Replay', old);

    await _runHousekeepingForTesting(makeConfig('current'), makeSettings(30));

    expect(fs.existsSync(replay)).toBe(false);
    expect(fs.existsSync(discovery)).toBe(false);
    expect(fs.existsSync(stray)).toBe(true);
    expect(fs.existsSync(prefixed)).toBe(true);
    if (recased) {
      expect(fs.existsSync(recased)).toBe(true);
    }
  });

  // 【補足】QWEN_RUNTIME_DIR が違えばデバッグログのディレクトリもマーカーも別になり、
  // 片方の掃除がもう片方を抑止しないこと。
  it('throttles cleanup independently for different runtime directories', async () => {
    const old = new Date(Date.now() - 60 * MS_PER_DAY);
    const firstRuntimeDir = path.join(qwenHome, 'runtime-a');
    const secondRuntimeDir = path.join(qwenHome, 'runtime-b');

    vi.stubEnv('QWEN_RUNTIME_DIR', firstRuntimeDir);
    debugRoot = path.join(firstRuntimeDir, DEBUG_DIR);
    const first = mkDebugLog(DEBUG_UUID_STALE, old);
    await _runHousekeepingForTesting(makeConfig('current'), makeSettings(30));

    vi.stubEnv('QWEN_RUNTIME_DIR', secondRuntimeDir);
    debugRoot = path.join(secondRuntimeDir, DEBUG_DIR);
    const second = mkDebugLog(DEBUG_UUID_RECENT, old);
    await _runHousekeepingForTesting(makeConfig('current'), makeSettings(30));

    expect(fs.existsSync(first)).toBe(false);
    expect(fs.existsSync(second)).toBe(false);
    expect(
      _getDebugLogsMarkerPathForTesting(
        qwenHome,
        path.join(firstRuntimeDir, DEBUG_DIR),
      ),
    ).not.toBe(
      _getDebugLogsMarkerPathForTesting(
        qwenHome,
        path.join(secondRuntimeDir, DEBUG_DIR),
      ),
    );
  });

  it('uses catch-up delay when the debug-logs marker is missing', async () => {
    // file-history marker fresh so only the debug marker forces catch-up.
    // file-history のマーカーを新しくして、catch-up の原因がデバッグログのマーカーだけになるようにする。
    fs.writeFileSync(path.join(qwenHome, _FILE_HISTORY_MARKER_FOR_TESTING), '');

    await expect(
      _getFirstPassDelayForTesting(makeConfig('s'), makeSettings(30)),
    ).resolves.toBe(60 * 1000);
  });

  // 【補足】file-history とデバッグログの両マーカーが新しければ、通常の 10 分後。
  // 【推測】このテストの Config には getContentGeneratorConfig が無いため OpenAI ログの対象は解決できず、
  // OpenAI のマーカーは判定に影響しない。
  it('uses the normal delay when both markers are fresh', async () => {
    fs.writeFileSync(path.join(qwenHome, _FILE_HISTORY_MARKER_FOR_TESTING), '');
    fs.writeFileSync(
      _getDebugLogsMarkerPathForTesting(qwenHome, debugRoot),
      '',
    );

    await expect(
      _getFirstPassDelayForTesting(makeConfig('s'), makeSettings(30)),
    ).resolves.toBe(10 * 60 * 1000);
  });
});

// 【補足】runPass: タイマーから呼ばれる 1 回分の実行。ここで例外が漏れると次回のタイマー登録が行われず、
// 以後ハウスキーピングが二度と動かなくなる（タイマーの連鎖が切れる）ため、その防御を検証する。
describe('_runPassForTesting (timer-chain defense)', () => {
  let qwenHome: string;

  beforeEach(() => {
    qwenHome = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-scheduler-test-'));
    vi.stubEnv('QWEN_HOME', qwenHome);
    resetInteraction();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(qwenHome, { recursive: true, force: true });
  });

  it('catches errors escaping runHousekeeping so the next pass still gets scheduled', async () => {
    // Backdate the last interaction so runPass doesn't take the idle defer
    // branch — otherwise the throwing config below is never reached and
    // this test would pass vacuously.
    // 最後の操作時刻を過去にずらし、runPass がアイドル待ちの延期分岐に入らないようにする。
    // そうしないと下の例外を投げる Config に到達せず、このテストは中身のないまま通ってしまう。
    _setLastInteractionForTesting(Date.now() - PAST_IDLE_THRESHOLD);

    const throwingConfig = {
      getSessionId: () => {
        throw new Error('boom');
      },
    } as unknown as Config;

    await expect(
      _runPassForTesting(throwingConfig, makeSettings(30)),
    ).resolves.toBeUndefined();
  });

  it('takes the defer branch when user interacted recently and never invokes the work path', async () => {
    // Mark interaction as "just now" — runPass should defer without ever
    // calling getSessionId().
    // 操作を「たった今」と記録する。runPass は getSessionId() を一度も呼ばずに延期するはず。
    noteInteraction();
    let invoked = false;
    const config = makeConfig(() => {
      invoked = true;
      return 'unused';
    });

    await _runPassForTesting(config, makeSettings(30));
    expect(invoked).toBe(false);
  });
});

describe('startBackgroundHousekeeping', () => {
  // We deliberately don't test the timer chain end-to-end here — vitest fake
  // timers don't compose cleanly with the async `await stat()` inside
  // scheduleFirstPass plus the runHousekeeping promise chain, and global
  // spyOn(setTimeout) is unreliable for module-scope references in this ESM
  // setup. The building blocks (needsCatchUp, runHousekeeping, runPass) are
  // covered above; the glue is a few lines of imperative scheduling that
  // should be verified by the manual smoke test in the pre-PR checklist.
  //
  // 日本語
  // タイマーの連鎖をエンドツーエンドでテストすることは意図的に避けている。vitest の偽タイマーは、
  // scheduleFirstPass 内の非同期 `await stat()` や runHousekeeping の Promise チェーンとうまく組み合わず、
  // またこの ESM 構成ではモジュールスコープで参照される setTimeout をグローバルに spyOn しても信頼できない。
  // 構成要素（needsCatchUp, runHousekeeping, runPass）は上でテスト済みで、それらをつなぐ部分は
  // 数行の命令的なスケジューリングにすぎないので、PR 前チェックリストの手動スモークテストで確認する。
  let qwenHome: string;

  beforeEach(() => {
    qwenHome = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-scheduler-test-'));
    vi.stubEnv('QWEN_HOME', qwenHome);
    _resetForTesting();
    resetInteraction();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(qwenHome, { recursive: true, force: true });
    _resetForTesting();
  });

  // 【補足】起動処理をブロックしないよう、同期的にすぐ戻り例外も投げないこと。
  it('returns synchronously without throwing', () => {
    const config = makeConfig('s');
    const settings = makeSettings(30);
    expect(() => startBackgroundHousekeeping(config, settings)).not.toThrow();
  });

  it('second call is a no-op (started flag)', async () => {
    const config = makeConfig('s');
    const settings = makeSettings(30);
    startBackgroundHousekeeping(config, settings);
    // Drain scheduleFirstPass's await.
    // scheduleFirstPass 内の await を消化させる（setImmediate でイベントループを 1 周回す）。
    await new Promise((r) => setImmediate(r));
    // Second call: no observable behavior. Pure smoke check that it doesn't
    // throw, doesn't reset state, and doesn't double-fire.
    // 2 回目の呼び出し: 観察できる動作は無い。例外を投げない・状態をリセットしない・二重に起動しない
    // ことを確かめるだけの簡単な確認（スモークチェック）。
    expect(() => startBackgroundHousekeeping(config, settings)).not.toThrow();
  });
});
