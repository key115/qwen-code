#!/usr/bin/env node

/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `npm run telemetry` の入口。テレメトリ（OpenTelemetry による
// トレース・メトリクス・ログ）をローカルで受け取る収集環境を起動するスクリプトを選んで実行する。
// - 送信先（target）の決定順: コマンドライン `--target=local|gcp` → ワークスペースの
//   .qwen/settings.json → ユーザーの ~/.qwen/settings.json の telemetry.target → 既定値 'local'。
// - 'local' なら scripts/local_telemetry.js（ローカルの Collector + Jaeger）、
//   'gcp' なら scripts/telemetry_gcp.js（Google Cloud へ転送する Collector）を子プロセスで起動する。
import { execSync } from 'node:child_process';
import path from 'node:path';
const { join } = path;
import { existsSync, readFileSync } from 'node:fs';
import os from 'node:os';
import { bootstrapHomeEnv, resolvePath } from './lib/qwen-home-bootstrap.js';

const projectRoot = join(import.meta.dirname, '..');

bootstrapHomeEnv();

const USER_SETTINGS_DIR = process.env.QWEN_HOME
  ? resolvePath(process.env.QWEN_HOME)
  : join(os.homedir(), '.qwen');
const USER_SETTINGS_PATH = join(USER_SETTINGS_DIR, 'settings.json');
const WORKSPACE_SETTINGS_PATH = join(projectRoot, '.qwen', 'settings.json');

let settingsTarget = undefined;

// 【補足】設定ファイルから telemetry.target を読む。`//` 行コメントを正規表現で取り除いてから
// JSON.parse する簡易実装（文字列中の "//" も消えてしまう点は割り切り【推測】）。
// オプショナルチェーン `?.` は telemetry が無ければ undefined を返す（Java の null チェック連鎖の省略形）。
function loadSettingsValue(filePath) {
  try {
    if (existsSync(filePath)) {
      const content = readFileSync(filePath, 'utf-8');
      const jsonContent = content.replace(/\/\/[^\n]*/g, '');
      const settings = JSON.parse(jsonContent);
      return settings.telemetry?.target;
    }
  } catch (e) {
    console.warn(
      `⚠️ Warning: Could not parse settings file at ${filePath}: ${e.message}`,
    );
  }
  return undefined;
}

settingsTarget = loadSettingsValue(WORKSPACE_SETTINGS_PATH);

if (!settingsTarget) {
  settingsTarget = loadSettingsValue(USER_SETTINGS_PATH);
}

let target = settingsTarget || 'local';
const allowedTargets = ['local', 'gcp'];

const targetArg = process.argv.find((arg) => arg.startsWith('--target='));
if (targetArg) {
  const potentialTarget = targetArg.split('=')[1];
  if (allowedTargets.includes(potentialTarget)) {
    target = potentialTarget;
    console.log(`⚙️  Using command-line target: ${target}`);
  } else {
    console.error(
      `🛑 Error: Invalid target '${potentialTarget}'. Allowed targets are: ${allowedTargets.join(', ')}.`,
    );
    process.exit(1);
  }
} else if (settingsTarget) {
  console.log(
    `⚙️ Using telemetry target from settings.json: ${settingsTarget}`,
  );
}

const scriptPath = join(
  projectRoot,
  'scripts',
  target === 'gcp' ? 'telemetry_gcp.js' : 'local_telemetry.js',
);

try {
  console.log(`🚀 Running telemetry script for target: ${target}.`);
  execSync(`node ${scriptPath}`, { stdio: 'inherit', cwd: projectRoot });
} catch (error) {
  console.error(`🛑 Failed to run telemetry script for target: ${target}`);
  console.error(error);
  process.exit(1);
}
