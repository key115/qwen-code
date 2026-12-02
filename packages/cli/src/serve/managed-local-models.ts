/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { AuthType } from '@qwen-code/qwen-code-core/core/contentGenerator.js';
import { ModelsConfig } from '@qwen-code/qwen-code-core/models/modelsConfig.js';
import { loadSettings } from '../config/settings.js';
import {
  getAuthTypeFromEnv,
  resolveCliGenerationConfig,
} from '../utils/modelConfigUtils.js';

// 【補足】このファイルの役割: マネージドローカルサーブ（`qwen serve` のマネージドローカルモード）で、
// Web UI に提示するモデル一覧と既定モデルを、ユーザー設定（settings.json の modelProviders 等）から作る。
// 呼び出し元: packages/cli/src/serve/managed-local-serve.ts（loadManagedLocalModels() を呼ぶ）。

// 【補足】UI に出すモデル 1 件分。modelId は設定上のモデル ID、label は表示名（未設定なら ID）。
export interface ManagedLocalModel {
  modelId: string;
  label: string;
}

// 【補足】処理の流れ:
// 1. ユーザー設定だけを読む（ワークスペース設定と .env は読まない、ワークスペースは非信頼扱い）。
//    任意のディレクトリの設定でモデル/認証情報が差し替わらないようにするため【推測】。
// 2. ModelsConfig で設定済みモデルを全列挙する。
// 3. Qwen OAuth のモデル、補助用途専用（fast/voice/vision/image のみ）のモデル、
//    ID が重複するモデル（どれを指すか曖昧になる）を除外する。
// 4. CLI と同じロジック（resolveCliGenerationConfig）で選択中のモデルを求め、
//    ID と認証種別が一致すればそれを先頭に移動し、defaultModelId として返す。
export function loadManagedLocalModels(): {
  models: ManagedLocalModel[];
  defaultModelId?: string;
} {
  const { merged } = loadSettings(process.cwd(), {
    skipLoadEnvironment: true,
    skipWorkspaceSettings: true,
    workspaceTrusted: false,
  });
  const configured = new ModelsConfig({
    modelProvidersConfig: merged.modelProviders,
    providerProtocolConfig: merged.providerProtocol,
  }).getAllConfiguredModels();
  const selection = resolveCliGenerationConfig({
    argv: {},
    settings: merged,
    selectedAuthType:
      merged.security?.auth?.selectedType ?? getAuthTypeFromEnv(),
  });
  const models = configured
    .filter(
      (model) =>
        model.authType !== AuthType.QWEN_OAUTH &&
        !model.fastOnly &&
        !model.voiceOnly &&
        !model.visionOnly &&
        !model.imageOnly &&
        configured.filter((candidate) => candidate.id === model.id).length ===
          1,
    )
    .map((model) => ({ modelId: model.id, label: model.label || model.id }));
  const selected = models.findIndex(
    (model) =>
      model.modelId === selection.model &&
      configured.some(
        (candidate) =>
          candidate.id === model.modelId &&
          candidate.authType === selection.authType,
      ),
  );
  if (selected > 0) models.unshift(...models.splice(selected, 1));
  return {
    models,
    defaultModelId: selected >= 0 ? selection.model : undefined,
  };
}
