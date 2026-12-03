/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { MutableRefObject } from 'react';
import {
  assertModelConfigSupported,
  getErrorMessage,
  isContextWindowSelectionEnabled,
  ModelNotFoundError,
  tokenLimit,
  type Config,
  type Model,
  type ModelConfig,
  type PermissionMode,
  type PermissionModeChangeContext,
  type ReasoningEffortLevel,
} from '@qwen-code/core';
import type { SessionHandle, SessionSettings } from '../../session/session.js';
import { sessionModelToOptionsModel } from '../commands/modelOptionsCommandUtils.js';

// 【補足】このファイルの役割: 既存の UI やスラッシュコマンドは core の Config オブジェクトを直接呼んで
// モデル名・推論の強さ（reasoning effort）・コンテキストウィンドウ・権限モードなどを読み書きする。
// 一方、現在の会話の設定は「セッション（SessionHandle）」側が持つ。そこで Config を JavaScript の Proxy で包み、
// 一部のメソッド呼び出しだけをセッション側へ振り替えた「見かけ上の Config」を返す。
// 呼び出し元: ui/AppContainer.tsx（createSessionConfig(baseConfig, sessionConfigBinding, ...)）。
// 【補足】Proxy は Java の動的プロキシ（java.lang.reflect.Proxy）に近い仕組みで、get トラップで
// 「プロパティ（メソッド）を読もうとした瞬間」に割り込み、別の関数を返せる。

/** Compatibility for existing UI/command Config calls; never given to an executor. */
// 既存の UI やコマンドによる Config の呼び出しとの互換性を保つためのもの。
// 実行器には渡さない。
export function createSessionConfig(
  config: Config,
  binding: MutableRefObject<{
    session: SessionHandle;
    settings: SessionSettings;
    kind?: 'local' | 'external';
  }>,
  reportError: (message: string) => void,
): Config {
  // 【補足】binding は React の ref（MutableRefObject）。.current を後から差し替えられるので、
  // セッションが切り替わっても Proxy を作り直さずに最新のセッション・設定を参照できる。
  // modelRevision は setModel の呼び出し回数。非同期の setModel 完了時に「より新しい呼び出しが来ていないか」を判定するために使う。
  let modelRevision = 0;
  // 【補足】セッションへの変更要求を投げっぱなし（fire-and-forget）で送り、失敗したら reportError で画面に知らせる。
  // `void` は Promise を意図的に待たないことを示す（未処理の Promise に対する lint 警告を避ける）。
  const send = (operation: string, request: Promise<unknown>) => {
    void request.catch((error: unknown) =>
      reportError(`Failed to ${operation}: ${getErrorMessage(error)}`),
    );
  };
  const getSessionModel = (key: string): Model | undefined => {
    const entry = binding.current.session
      .getState()
      .models?.find((model) => model.modelId === key || model.value === key);
    return entry ? sessionModelToOptionsModel(entry).preferenceModel : undefined;
  };
  // 【補足】モデルプロバイダーマネージャーも Proxy で包み、getMainModel/getModel/getModelConfig/setModelConfig を
  // セッションのモデル一覧・設定に基づく実装に差し替える。それ以外のメソッドは元のオブジェクトに委譲する。
  // `??=` は「undefined/null のときだけ代入」する演算子で、最初の 1 回だけ Proxy を作る遅延初期化になっている。
  // 最後の `value.bind(target)` は、メソッド内の this が Proxy ではなく元のオブジェクトを指すようにするため。
  let sessionManager: ReturnType<Config['getModelProviderManager']> | undefined;
  const getSessionManager = () => {
    sessionManager ??= new Proxy(config.getModelProviderManager(), {
      get(target, property) {
        if (property === 'getMainModel')
          return async (): Promise<Model> => {
            const key = binding.current.settings.model;
            const model = getSessionModel(key);
            if (!model) {
              throw new ModelNotFoundError(
                `Main model "${key}" not found in the bound session's catalog.`,
                404,
              );
            }
            return model;
          };
        if (property === 'getModel')
          return async (key: string): Promise<Model | undefined> =>
            getSessionModel(key) ?? target.getModel(key);
        if (property === 'getModelConfig')
          return (model: Model): ModelConfig | undefined =>
            model.key === binding.current.settings.model
              ? {
                  reasoning: {
                    effort: binding.current.settings.reasoningEffort,
                  },
                  context: {
                    contextWindow: binding.current.settings.contextWindow,
                  },
                }
              : undefined;
        if (property === 'setModelConfig')
          return (model: Model, patch: ModelConfig): boolean => {
            if (model.key !== binding.current.settings.model) return false;
            assertModelConfigSupported(model, patch);
            if (patch.reasoning && 'effort' in patch.reasoning) {
              const effort = patch.reasoning.effort;
              binding.current.settings = {
                ...binding.current.settings,
                reasoningEffort: effort,
              };
              send(
                'set reasoning effort',
                binding.current.session.setModel(model.key, effort),
              );
            }
            if (patch.context && 'contextWindow' in patch.context) {
              const contextWindow = patch.context.contextWindow;
              binding.current.settings = {
                ...binding.current.settings,
                contextWindow,
              };
              send(
                'set context window',
                binding.current.session.setContextWindow(contextWindow),
              );
            }
            return true;
          };
        const value = (target as unknown as Record<PropertyKey, unknown>)[
          property
        ];
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    return sessionManager;
  };
  // 【補足】Config 本体の Proxy。get トラップの判定順:
  // 1. ローカルセッション（kind === 'local'）では、getPermissionMode / setPermissionMode / setModel /
  //    persistSessionTitle 以外は元の Config をそのまま使う（セッションがまだない場合はこれらも含めて全部）。
  // 2. 'config' プロパティは Proxy 自身を返す（config.config のような参照でも差し替え後の見え方を保つ）。
  // 3. モデル・推論強度・コンテキストウィンドウ・権限モード・タイトル関連はセッション側の値・操作に振り替える。
  // 4. それ以外はすべて元の Config に委譲する。
  const view = new Proxy(config, {
    get(target, property) {
      // Native model selection and preferences keep their original Config methods.
      // ネイティブのモデル選択と設定には、従来の Config メソッドを使う。
      if (
        binding.current.kind === 'local' &&
        property !== 'config' &&
        (!binding.current.session ||
          (property !== 'getPermissionMode' &&
            property !== 'setPermissionMode' &&
            property !== 'setModel' &&
            property !== 'persistSessionTitle'))
      ) {
        const value = (target as unknown as Record<PropertyKey, unknown>)[
          property
        ];
        return typeof value === 'function' ? value.bind(target) : value;
      }
      if (property === 'config') return view;
      if (property === 'getModelProviderManager') return getSessionManager;
      if (property === 'getModel' || property === 'getActiveModel')
        return () => binding.current.settings.model;
      if (property === 'getReasoningEffort')
        return (model?: string) =>
          model === undefined || model === binding.current.settings.model
            ? binding.current.settings.reasoningEffort
            : undefined;
      if (property === 'getContextWindow')
        return () =>
          isContextWindowSelectionEnabled()
            ? binding.current.settings.contextWindow
            : undefined;
      if (property === 'getEffectiveContextWindow')
        return (
          model: Model | undefined,
          modelId = model?.key ?? binding.current.settings.model,
        ) =>
          isContextWindowSelectionEnabled()
            ? config.resolveEffectiveContextWindow(
                model,
                binding.current.settings.contextWindow,
                modelId,
              )
            : tokenLimit(model);
      if (property === 'setModel')
        return async (
          model: string,
          sessionOnly?: boolean,
          reasoningEffort?: ReasoningEffortLevel,
          contextWindow?: number,
        ) => {
          if (binding.current.kind === 'local') {
            const saved = await binding.current.session.setModel(
              model,
              undefined,
              undefined,
              { sessionOnly },
            );
            return saved !== false;
          }
          // 【補足】外部セッションでの setModel は非同期で時間がかかる。await の間に別の setModel が呼ばれたり、
          // セッションや認証情報（identity）が切り替わったりした場合は、古い結果で設定を上書きしないよう false を返す
          // （後勝ちを保証するための世代番号による競合対策）。
          const revision = ++modelRevision;
          const identity = config.getModelRequestIdentity();
          const sessionId = config.getSessionId();
          const session = binding.current.session;
          await session.setModel(model, reasoningEffort, contextWindow);
          if (
            revision !== modelRevision ||
            session !== binding.current.session ||
            identity !== config.getModelRequestIdentity() ||
            sessionId !== config.getSessionId()
          )
            return false;
          binding.current.settings = {
            ...binding.current.settings,
            model,
            ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
            ...(contextWindow !== undefined ? { contextWindow } : {}),
          };
          return true;
        };
      if (property === 'setReasoningEffort')
        return (reasoningEffort?: ReasoningEffortLevel) => {
          binding.current.settings = {
            ...binding.current.settings,
            reasoningEffort,
          };
          send(
            'set reasoning effort',
            binding.current.session.setModel(
              binding.current.settings.model,
              reasoningEffort,
              undefined,
            ),
          );
        };
      if (property === 'setContextWindow')
        return (contextWindow?: number) => {
          binding.current.settings = {
            ...binding.current.settings,
            contextWindow,
          };
          send(
            'set context window',
            binding.current.session.setContextWindow(contextWindow),
          );
        };
      if (property === 'setModelPreference') return () => undefined;
      if (property === 'getPermissionMode')
        return () => binding.current.settings.permissionMode;
      if (property === 'setPermissionMode')
        return (
          permissionMode: PermissionMode,
          context?: PermissionModeChangeContext,
        ) => {
          // 【補足】先に手元の設定を新しいモードに更新し（画面に即反映）、セッションへの要求の送信自体が
          // 同期的に例外を投げた場合だけ元のモードに戻す。非同期の失敗は send() が reportError で知らせるだけで、
          // 手元の設定は戻さない点に注意。
          const previous = binding.current.settings.permissionMode;
          binding.current.settings = {
            ...binding.current.settings,
            permissionMode,
          };
          try {
            send(
              'set permission mode',
              binding.current.kind === 'local'
                ? binding.current.session.setPermissionMode(
                    permissionMode,
                    context,
                  )
                : binding.current.session.setPermissionMode(permissionMode),
            );
          } catch (error) {
            binding.current.settings = {
              ...binding.current.settings,
              permissionMode: previous,
            };
            throw error;
          }
        };
      if (property === 'persistSessionTitle')
        return (title: string) => binding.current.session.setTitle(title);
      const value = (target as unknown as Record<PropertyKey, unknown>)[
        property
      ];
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return view;
}
