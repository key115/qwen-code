/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';

import {
  scrubInheritedLoaderEnv,
  scrubNodeOptionsLoaderFlags,
} from '../config/shared-env-keys.js';
import { writeStderrLine } from '../utils/stdioHelpers.js';

/**
 * The interactive UI creates an `Intl.Segmenter` at module load
 * (`ui/utils/textUtils.ts`). On a Node runtime built with small-icu and no
 * data package (RHEL/Fedora ship it as `nodejs-full-i18n`), the constructor
 * succeeds silently and the first `.segment()` call dereferences the missing
 * break-iterator data: the coredump lands in
 * `Builtin_SegmenterPrototypeSegment`, and the relaunch loop turns it into a
 * silent return to the shell. Probe a real segmentation in a throwaway child
 * before that import so a broken host gets an actionable error instead of a
 * SIGSEGV (#11747).
 *
 * 日本語
 * 対話 UI はモジュール読み込み時に `Intl.Segmenter` を作成する（`ui/utils/textUtils.ts`）。
 * small-icu 用にビルドされ、別途データパッケージが入っていない Node でも、コンストラクターはエラーを返さない。RHEL と Fedora ではそのデータを `nodejs-full-i18n` で提供する。
 * 最初の `.segment()` 呼び出しで未ロードの境界判定データを参照し、`Builtin_SegmenterPrototypeSegment` でコアダンプが発生する。再起動のループを通ると、利用者には何も表示されずにシェルへ戻るように見える。
 * モジュールをインポートする前に、使い捨ての子プロセスで実際に文字列を分割する。ホストに問題があれば SIGSEGV で終わる前に、対処方法が分かるエラーを出す（#11747）。
 */

const PROBE_SOURCE =
  '[...new Intl.Segmenter("en", { granularity: "grapheme" }).segment("q")];';

const ICU_ERROR_MESSAGE = [
  'Qwen Code cannot start the interactive UI: this Node.js runtime is missing',
  'full ICU data, and segmenting text with Intl.Segmenter crashes the process.',
  'Install the full ICU package for your Node distribution',
  '(e.g. `sudo dnf install nodejs-full-i18n` on RHEL) or use a Node build',
  'with full-icu, then run qwen again.',
].join(' ');

type ProbeResult = {
  status: number | null;
  signal: NodeJS.Signals | null;
  error?: Error;
};

type Probe = (command: string, args: string[]) => ProbeResult;

const defaultProbe: Probe = (command, args) => {
  // An inherited NODE_OPTIONS with a failing --require/--import would crash
  // the child for reasons unrelated to ICU and produce a wrong diagnosis, so
  // the child gets the canonical loader-env scrub; NODE_OPTIONS itself is
  // restored after a hook-only scrub because it also carries --icu-data-dir,
  // which a host repaired that way still needs in the child.
  //
  // 日本語
  // 親の NODE_OPTIONS に失敗する --require または --import があると、
  // ICU とは無関係に子プロセスが停止し、判定を誤る。
  // そのため、子プロセスにはローダー用の環境変数を除去する共通処理を適用する。
  // NODE_OPTIONS はローダーフックだけを取り除いた形に戻す。--icu-data-dir も含み得るためである。
  // そのフラグで ICU を補ったホストでは、子プロセスにも同じ指定が必要になる。
  const env = { ...process.env };
  scrubInheritedLoaderEnv(env);
  for (const key of ['NODE_OPTIONS', 'npm_config_node_options']) {
    const inherited = process.env[key];
    if (inherited) {
      const kept = scrubNodeOptionsLoaderFlags(inherited);
      if (kept) {
        env[key] = kept;
      }
    }
  }
  return spawnSync(command, args, { stdio: 'ignore', env });
};

/** True when a recorded icu_small value means the runtime might lack full ICU. （記録された icu_small の値から、実行環境に完全な ICU がない可能性を判定する。） */
export function icuSmallNeedsProbe(icuSmall: unknown): boolean {
  // Official and full-icu builds report icu_small as false and skip the child
  // entirely. Probe on any other value: small-icu builds (true, the RHEL
  // failure case) and builds that don't record the key at all (unknown, probe
  // to be safe).
  //
  // 日本語
  // Node 公式ビルドと full-icu ビルドは icu_small が false なので、
  // 子プロセスで検査する必要はない。small-icu ビルド（true。RHEL の問題がこれに当たる）と、
  // この項目を記録しないビルドでは検査する。
  // ビルド構成が不明な場合も検査しておく。
  return icuSmall !== false && icuSmall !== 'false';
}

/** True when the runtime might lack full ICU and needs the child probe. （完全な ICU がない可能性があり、子プロセスでの検査が必要なら true。） */
function needsProbe(): boolean {
  // Guard the Intl binding itself first: on a no-icu build the namespace may
  // not exist at all, and `typeof Intl.Segmenter` would throw ReferenceError
  // instead of reporting the missing segmenter.
  //
  // 日本語
  // まず Intl 自体が存在するかを確認する。no-icu ビルドには Intl がない場合がある。
  // 確認せずに `typeof Intl.Segmenter` を評価すると ReferenceError が発生し、
  // Segmenter がないことを報告できなくなる。
  if (typeof Intl === 'undefined' || typeof Intl.Segmenter === 'undefined') {
    return true;
  }
  // Node records its build-time ICU shape in process.config.variables.
  //
  // 日本語
  // ビルド時の ICU 構成は process.config.variables に記録される。
  const variables = process.config.variables as Record<string, unknown>;
  return icuSmallNeedsProbe(variables['icu_small']);
}

/** Launch args for the probe child: forward an --icu-data-dir the user passed. （検査用の子プロセスに、利用者が指定した --icu-data-dir を引き継ぐ。） */
function probeArgs(): string[] {
  // A user who repairs ICU with Node's own --icu-data-dir has a working
  // parent; the child must see the same data directory or it faults and
  // misdiagnoses the host as ICU-less. Both the space and = forms occur.
  //
  // 日本語
  // Node の --icu-data-dir で ICU を補っている場合、親プロセスは正常に動く。
  // 子プロセスが同じディレクトリを参照しなければ異常終了し、
  // ホストに ICU がないと誤判定する。空白区切りと = 付きの両方に対応する。
  const execArgv = process.execArgv;
  const icuArgs: string[] = [];
  for (let i = 0; i < execArgv.length; i++) {
    const arg = execArgv[i];
    if (arg === undefined) continue;
    if (arg === '--icu-data-dir' && execArgv[i + 1] !== undefined) {
      icuArgs.push(arg, execArgv[i + 1]!);
      i++;
    } else if (arg.startsWith('--icu-data-dir=')) {
      icuArgs.push(arg);
    }
  }
  return [...icuArgs, '-e', PROBE_SOURCE];
}

export function assertFullIcuAvailable(probe: Probe = defaultProbe): void {
  if (!needsProbe()) {
    return;
  }
  let result: ProbeResult;
  try {
    result = probe(process.execPath, probeArgs());
  } catch {
    result = { status: null, signal: null, error: new Error('probe threw') };
  }
  if (result.error) {
    // A child that never started is not a verdict on this host's ICU data:
    // warn and continue rather than refuse a healthy host.
    //
    // 日本語
    // 子プロセスの起動に失敗しても、ホストの ICU データを検査したことにはならない。
    // 正常なホストを拒否しないよう、警告して処理を続ける。
    writeStderrLine(
      'Qwen Code could not probe the Node.js ICU runtime (the probe process ' +
        'failed to start); continuing without the check.',
    );
    return;
  }
  if (result.signal || result.status !== 0) {
    writeStderrLine(ICU_ERROR_MESSAGE);
    process.exit(1);
  }
}
