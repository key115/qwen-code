/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * `qwen-live init` — interactive setup wizard.
 *
 * Scans the user's machine for supported coding agents, lets them pick a
 * default backend, collects their DashScope API key, checks/installs the
 * Live Host app, and writes ~/.qwen-live/config.json.
 *
 * 日本語
 * `qwen-live init` — 対話式のセットアップウィザード。
 *
 * ユーザーのマシンで対応しているコーディングエージェントを探し、既定のバックエンドを選ばせ、
 * DashScope の API キーを入力してもらい、Live Host アプリの確認・インストールを行い、
 * ~/.qwen-live/config.json を書き出す。
 */

// 【補足】このファイルの役割:
// - 呼び出し元: packages/qwen-live/src/index.ts の runCli()（`qwen-live init` 実行時）。
// - 対話 UI には npm パッケージ prompts を使う。各 prompts() 呼び出しは Promise を返し、ユーザーが
//   Ctrl+C / Esc で中断すると value が undefined になるので、そのたびに「キャンセル」と表示して終了する。
// - エージェント検出は agent-detector.ts の detectAgents()、Host アプリの導入は host/live-host-installer.ts、
//   メモリ設定の初期値は memory/config.ts の initialMemoryConfig() を使う。
// - 書き出した config.json は config.ts の loadConfig() が起動時に読む。
// - 【注意】保存先は ~/.qwen-live 固定で、環境変数 QWEN_LIVE_DATA_DIR（config.ts / index.ts が参照）は見ていない。
// - テスト: packages/qwen-live/src/init.test.ts

/* eslint-disable no-console -- this is a CLI wizard; console is its UI */

import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import prompts from 'prompts';
import { detectAgents, type DetectedAgent } from './agent-detector.js';
import { DEFAULT_PROACTIVE_CONFIG, type ProactiveConfig } from './config.js';
import { LiveHostInstaller } from './host/live-host-installer.js';
import { initialMemoryConfig } from './memory/config.js';
import {
  displayLiveMessage,
  isLiveLanguage,
  liveText,
  type LiveLanguage,
  type LiveMessageKey,
  type LiveMessageParams,
} from './i18n/messages.js';

// 【補足】設定ファイルの保存先（モジュール読み込み時に一度だけ決まる）。
const CONFIG_DIR = join(homedir(), '.qwen-live');
const CONFIG_PATH = join(CONFIG_DIR, 'config.json');

// 【補足】config.json に書き出すバックエンド（ACP で接続するコーディングエージェント）定義の形。
// command/args/env はエージェントを起動するコマンド、default は既定バックエンドの印。
interface RawBackend {
  name: string;
  kind: 'acp';
  command: string;
  args: string[];
  env?: Record<string, string>;
  cwd?: string;
  default?: boolean;
}

// 【補足】init が書き出す config.json の形（config.ts が読む設定の一部）。
// `ReturnType<typeof initialMemoryConfig>` は関数の戻り値型をそのまま型として使う書き方。
interface RawConfig {
  language?: LiveLanguage;
  realtimeApiKey?: string;
  realtimeEndpoint?: string;
  realtimeModel?: string;
  voice?: string;
  defaultCwd?: string;
  backends?: RawBackend[];
  port?: number;
  visualInput?: {
    source: 'screen' | 'camera';
    mode: 'on-demand' | 'live-feed';
    fps: number;
    cameraResolution: { width: number; height: number };
    cameraSnapshotResolution: 'native' | { width: number; height: number };
    liveResolution: { width: number; height: number };
    snapshotResolution: 'native' | { width: number; height: number };
  };
  proactive?: ProactiveConfig;
  memory?: ReturnType<typeof initialMemoryConfig>;
}

// 【補足】ウィザード本体。手順は本文の番号付きコメント（1〜10）のとおり。先に UI 言語を選ばせ、以降の文言は
// その言語で表示する。途中でキャンセルされたら設定ファイルには何も書かずに return する。
export async function runInit(): Promise<void> {
  let previousLanguage: LiveLanguage | undefined;
  if (existsSync(CONFIG_PATH)) {
    try {
      const existing: unknown = JSON.parse(
        readFileSync(CONFIG_PATH, 'utf8').replace(/^\uFEFF/u, ''),
      );
      if (
        existing &&
        typeof existing === 'object' &&
        'language' in existing &&
        isLiveLanguage(existing.language)
      )
        previousLanguage = existing.language;
    } catch {
      /* The overwrite prompt still protects the existing file. */
      // （訳）既存ファイルが読めなくても、後の上書き確認プロンプトで既存ファイルは守られる。
    }
  }
  // 【補足】言語選択は toggle（左右切替）プロンプト。active（右）が English、inactive（左）が 简体中文。
  // 既存設定が 'en' なら English を初期選択にする。結果が boolean でなければ中断とみなす。
  // t() は選んだ言語で文言を引くためのショートハンド（クロージャ）。
  const languageAnswer = await prompts({
    type: 'toggle',
    name: 'value',
    message: liveText('en', 'language.choose'),
    inactive: liveText('zh-CN', 'language.chinese'),
    active: liveText('en', 'language.english'),
    initial: previousLanguage === 'en',
  });
  if (typeof languageAnswer.value !== 'boolean') return;
  const language: LiveLanguage = languageAnswer.value ? 'en' : 'zh-CN';
  const t = (key: LiveMessageKey, params?: LiveMessageParams) =>
    liveText(language, key, params);
  const confirmLabels = {
    yes: t('init.yes'),
    no: t('init.no'),
    yesOption: t('init.yesOption'),
    noOption: t('init.noOption'),
  };
  const selectLabels = {
    hint: t('init.selectHint'),
    warn: t('init.selectDisabled'),
  };
  console.log(`\n  ${t('init.title')}\n  ================\n`);

  // 1. Check existing config
  // 1. 既存の設定ファイルを確認する（あれば上書きするか尋ね、No なら終了）
  if (existsSync(CONFIG_PATH)) {
    const overwrite = await prompts({
      type: 'confirm',
      ...confirmLabels,
      name: 'value',
      message: t('init.overwrite'),
      initial: false,
    });
    if (!overwrite.value) {
      console.log(`\n  ${t('init.keep')}\n`);
      return;
    }
  }

  // 2. Scan for agents
  // 2. インストール済みのエージェントを探す（見つからなければ導入方法を案内して終了）
  console.log(`  ${t('init.scanning')}\n`);
  const agents = detectAgents();
  if (agents.length === 0) {
    console.log(`  ${t('init.noAgents')}`);
    console.log(`  ${t('init.installAgent')}\n`);
    console.log(`  ${t('init.manualConfig')}\n`);
    return;
  }
  for (const agent of agents) {
    console.log(`  ✓ ${agent.label} (${agent.version})`);
  }
  console.log();

  // 3. Select default backend
  // 3. 既定のバックエンドを選ぶ
  const defaultChoice = await prompts({
    type: 'select',
    ...selectLabels,
    name: 'value',
    message: t('init.defaultAgent'),
    choices: agents.map((agent) => ({
      title: `${agent.label} (${agent.version})`,
      value: agent.name,
    })),
    initial: 0,
  });
  if (defaultChoice.value === undefined) {
    console.log(`\n  ${t('init.cancelled')}\n`);
    return;
  }

  // 4. Add additional backends
  // 4. 追加のバックエンドを登録する
  // 【補足】残りのエージェントがある間、「追加しますか？」→「どれを？」を繰り返す。選んだものは available から除く。
  // `find(...)!` の `!` は非 null アサーション（ここでは必ず見つかる前提で undefined を型から除く）。
  const backends: RawBackend[] = [];
  const remaining = agents.filter((a) => a.name !== defaultChoice.value);
  let addMore = remaining.length > 0;
  const available = [...remaining];
  while (addMore && available.length > 0) {
    const more = await prompts({
      type: 'confirm',
      ...confirmLabels,
      name: 'value',
      message: t('init.addAgent', { count: available.length }),
      initial: false,
    });
    if (typeof more.value !== 'boolean') {
      console.log(`\n  ${t('init.cancelled')}\n`);
      return;
    }
    if (!more.value) {
      addMore = false;
      break;
    }
    const pick = await prompts({
      type: 'select',
      ...selectLabels,
      name: 'value',
      message: t('init.whichAgent'),
      choices: available.map((agent) => ({
        title: `${agent.label} (${agent.version})`,
        value: agent.name,
      })),
      initial: 0,
    });
    if (pick.value === undefined) {
      console.log(`\n  ${t('init.cancelled')}\n`);
      return;
    }
    const agent = available.find((a) => a.name === pick.value)!;
    backends.push(toRawBackend(agent, false));
    const idx = available.indexOf(agent);
    if (idx !== -1) available.splice(idx, 1);
  }

  // Build the default backend
  // 既定バックエンドを作り、配列の先頭に入れる（unshift）
  const defaultAgent = agents.find((a) => a.name === defaultChoice.value)!;
  backends.unshift(toRawBackend(defaultAgent, true));

  // 5. API key
  // 5. API キー
  // 【補足】環境変数 DASHSCOPE_API_KEY（優先）または QWEN_LIVE_REALTIME_API_KEY があれば、それを使うか尋ねる。
  // 使わない場合は環境変数を unset するよう案内する（config.ts の loadConfig() は環境変数を config.json より優先するため）。
  // 無ければ password プロンプト（入力が伏せ字になる）で入力させる。入力されたキーは config.json に平文で保存される。
  const envKeyName = process.env['DASHSCOPE_API_KEY']
    ? 'DASHSCOPE_API_KEY'
    : process.env['QWEN_LIVE_REALTIME_API_KEY']
      ? 'QWEN_LIVE_REALTIME_API_KEY'
      : undefined;
  const envKey = envKeyName ? process.env[envKeyName] : undefined;
  let apiKey: string | undefined;
  if (envKey) {
    const useEnv = await prompts({
      type: 'confirm',
      ...confirmLabels,
      name: 'value',
      message: t('init.useEnv', { name: envKeyName! }),
      initial: true,
    });
    if (typeof useEnv.value !== 'boolean') {
      console.log(`\n  ${t('init.cancelled')}\n`);
      return;
    }
    if (useEnv.value) {
      apiKey = envKey;
    } else {
      console.log(`  ${t('init.unsetEnv', { name: envKeyName! })}`);
    }
  }
  if (!apiKey) {
    const keyPrompt = await prompts({
      type: 'password',
      name: 'value',
      message: t('init.apiKey'),
      validate: (val: string) =>
        val.trim().length > 0 || t('init.apiKeyRequired'),
    });
    apiKey = keyPrompt.value?.trim();
  }
  if (!apiKey) {
    console.log(`\n  ${t('init.cancelledKey')}\n`);
    return;
  }

  // 6. Realtime API name
  // 6. Realtime API（リアルタイム音声モデル）名
  const modelPrompt = await prompts({
    type: 'text',
    name: 'value',
    message: t('init.apiName'),
    initial: 'qwen3.5-omni-plus-realtime',
    validate: (value: string) =>
      value.trim().length > 0 || t('init.apiNameRequired'),
  });
  const realtimeModel =
    typeof modelPrompt.value === 'string'
      ? modelPrompt.value.trim()
      : undefined;
  if (!realtimeModel) {
    console.log(`\n  ${t('init.cancelled')}\n`);
    return;
  }

  // 【補足】メモリ（会話の記憶）機能を有効にするか、有効ならそのためのモデル名を尋ねる。
  // モデル名の検証: 空でない・256 文字以内・制御文字など（Unicode の \p{C} カテゴリ）を含まない。
  const memoryPrompt = await prompts({
    type: 'confirm',
    ...confirmLabels,
    name: 'value',
    message: t('init.memoryEnabled'),
    initial: true,
  });
  if (typeof memoryPrompt.value !== 'boolean') {
    console.log(`\n  ${t('init.cancelled')}\n`);
    return;
  }
  let memoryModel = 'qwen3.7-plus';
  if (memoryPrompt.value) {
    const memoryModelPrompt = await prompts({
      type: 'text',
      name: 'value',
      message: t('init.memoryModel'),
      initial: memoryModel,
      validate: (value: string) =>
        (value.trim().length > 0 &&
          value.trim().length <= 256 &&
          !/\p{C}/u.test(value)) ||
        t('init.modelRequired'),
    });
    if (
      typeof memoryModelPrompt.value !== 'string' ||
      !memoryModelPrompt.value.trim()
    ) {
      console.log(`\n  ${t('init.cancelled')}\n`);
      return;
    }
    memoryModel = memoryModelPrompt.value.trim();
  }

  // 7. Working directory
  // 7. 作業ディレクトリ（既定はカレントディレクトリ）
  const cwdPrompt = await prompts({
    type: 'text',
    name: 'value',
    message: t('init.cwd'),
    initial: process.cwd(),
  });
  if (cwdPrompt.value === undefined) {
    console.log(`\n  ${t('init.cancelled')}\n`);
    return;
  }
  const defaultCwd = cwdPrompt.value || process.cwd();

  // 8. Host app (macOS only)
  // 8. Host アプリ（macOS のみ）
  // 【補足】LiveHostInstaller.refresh() で状態を確認し、installed なら完了、missing ならインストールするか尋ねて
  // ensureInstalled()（ダウンロード → 検証 → 配置 → 起動）を実行する。エラー状態ならメッセージを表示して続行する。
  // Host のインストール失敗はセットアップ全体の失敗にはせず、最後のサマリー（hostStatus）に反映するだけ。
  // status.message は liveMessage() でエンコードされているので displayLiveMessage() で選択言語に翻訳して表示する。
  let hostStatus = t('init.hostSkipped');
  if (process.platform === 'darwin') {
    console.log(`\n  ${t('init.hostChecking')}`);
    const installer = new LiveHostInstaller();
    const status = await installer.refresh();
    if (status.state === 'installed') {
      console.log(
        `  ✓ ${t('init.hostInstalled', { version: status.version! })}`,
      );
      hostStatus = t('init.hostReady');
    } else if (status.state === 'missing') {
      const install = await prompts({
        type: 'confirm',
        ...confirmLabels,
        name: 'value',
        message: t('init.hostInstall'),
        initial: true,
      });
      if (typeof install.value !== 'boolean') {
        console.log(`\n  ${t('init.cancelled')}\n`);
        return;
      }
      if (install.value) {
        console.log(`  ${t('init.hostInstalling')}`);
        const result = await installer.ensureInstalled();
        if (result.state === 'installed') {
          console.log(
            `  ✓ ${t('init.hostInstalled', { version: result.version! })}`,
          );
          hostStatus = t('init.hostReady');
        } else {
          console.log(
            `  ✗ ${t('init.hostInstallFailed', { detail: result.message ? displayLiveMessage(language, result.message) : t('init.unknownError') })}`,
          );
          hostStatus = t('init.hostFailed');
        }
      } else {
        hostStatus = t('init.hostSkipped');
      }
    } else {
      console.log(
        `  ! ${t('init.hostCheckFailed', { detail: status.message ? displayLiveMessage(language, status.message) : t('init.unknownError') })}`,
      );
      hostStatus = t('init.hostError');
    }
  } else {
    console.log(`\n  ${t('init.hostMacOnly')}`);
    hostStatus = t('init.hostUnsupported');
  }

  // 9. Write config
  // 9. 設定ファイルを書き出す
  // 【補足】映像入力は「画面・必要時のみ・1fps」を既定にする。一時ファイル（.tmp、権限 0o600）に書いてから
  // rename で置き換えるので、書き込み途中の壊れた config.json が残らない。
  // （language-preferences.ts と違い固定名の .tmp を使い、fsync もしていない）
  const config: RawConfig = {
    language,
    realtimeApiKey: apiKey,
    realtimeModel,
    visualInput: {
      source: 'screen',
      mode: 'on-demand',
      fps: 1,
      cameraResolution: { width: 1280, height: 720 },
      cameraSnapshotResolution: 'native',
      liveResolution: { width: 1280, height: 720 },
      snapshotResolution: 'native',
    },
    proactive: DEFAULT_PROACTIVE_CONFIG,
    memory: initialMemoryConfig(memoryPrompt.value, memoryModel),
    defaultCwd,
    backends,
  };

  mkdirSync(CONFIG_DIR, { recursive: true });
  const tmpPath = CONFIG_PATH + '.tmp';
  writeFileSync(tmpPath, JSON.stringify(config, null, 2) + '\n', {
    mode: 0o600,
  });
  renameSync(tmpPath, CONFIG_PATH);

  // 10. Done
  // 10. 完了（保存先と選択内容のサマリーを表示）
  console.log(`\n  ✓ ${t('init.saved', { path: CONFIG_PATH })}`);
  console.log(`  ✓ ${t('init.backendSummary', { name: defaultAgent.label })}`);
  console.log(`  ✓ ${t('init.apiSummary', { name: realtimeModel })}`);
  console.log(
    `  ✓ ${t('init.memorySummary', { name: memoryPrompt.value ? memoryModel : t('init.disabled') })}`,
  );
  console.log(`  ✓ ${t('init.hostSummary', { status: hostStatus })}`);
  console.log(`\n  ${t('init.run')}\n`);
}

// 【補足】検出したエージェント情報を config.json 用のバックエンド定義に変換する。
// env が空なら項目自体を省き、既定でなければ default も省く（条件付きスプレッド `...(cond ? {...} : {})` の定番の書き方）。
function toRawBackend(agent: DetectedAgent, isDefault: boolean): RawBackend {
  return {
    name: agent.name,
    kind: 'acp',
    command: agent.command,
    args: agent.args,
    ...(Object.keys(agent.env ?? {}).length > 0 ? { env: agent.env } : {}),
    ...(isDefault ? { default: true } : {}),
  };
}
