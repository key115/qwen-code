/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useDaemonAvailability } from '../../availability-context.js';
import { useCallback, useEffect, useMemo, useState } from 'react';
import type {
  DaemonSkillInstallRequest,
  DaemonSkillArchiveInstallRequest,
  DaemonSkillScope,
  DaemonWorkspaceRuntimeStatus,
} from '@qwen-code/sdk/daemon';
import { useDaemonWorkspaceEventSignals } from '../../session/DaemonSessionProvider.js';
import { useDaemonWorkspace } from '../DaemonWorkspaceProvider.js';
import type { DaemonResourceOptions } from '../types.js';
import { useDaemonResource } from './useDaemonResource.js';
import { useWorkspaceEventReload } from './useWorkspaceEventReload.js';

// 【補足】このファイルの役割: Skills（エージェントが必要に応じて読み込む手順書・能力パッケージ）の一覧と
// 有効化/インストール/アーカイブインストール/削除の操作を提供する React フック。
// daemon-react-sdk.ts では useSkills として公開され、Skills 管理画面が利用する【推測】。
// デーモンの機能（capabilities）によって 2 つのモードがある:
//   - 分割モード（'workspace_skills_config_runtime' 対応）: 設定上の Skill 一覧（config）と、
//     実行中ランタイムが実際に読み込んだ Skill 一覧（runtime）を別々に取得し、ランタイムが最新なら両者をマージする。
//     ランタイム状態は 5 秒ごとに監視し、エポック（runtimeEpoch: ランタイム再起動の世代番号）や Skill の
//     revision が変わったら再取得する。
//   - レガシーモード（旧デーモン）: actions の loadSkillsStatus 等を使い、プライマリワークスペースのみ対応。
// 関連: ../load-ready-skills.ts（ランタイムの Skill 準備完了を待つヘルパー）。

interface DaemonSkillsOptions extends DaemonResourceOptions {
  workspaceCwd?: string;
}

// 【補足】ランタイム状態の監視（ポーリング）間隔。
const RUNTIME_STATUS_POLL_MS = 5_000;

// 【補足】レガシーモードで別ワークスペースが指定された場合は操作できないので例外を投げるガード関数。
function requireLegacyPrimary(workspaceMismatch: boolean): void {
  if (workspaceMismatch) {
    throw new Error(
      'Legacy Skills management supports only the primary workspace.',
    );
  }
}

export function useDaemonSkills(options: DaemonSkillsOptions = {}) {
  const { actions, capabilities, client, workspaceCwd } = useDaemonWorkspace();
  const daemonAvailable = useDaemonAvailability() === 'available';
  const { workspaceCwd: requestedWorkspaceCwd, ...resourceOptions } = options;
  const targetWorkspaceCwd = requestedWorkspaceCwd ?? workspaceCwd;
  const workspaceClient = useMemo(
    () =>
      targetWorkspaceCwd
        ? client.workspaceByCwd(targetWorkspaceCwd)
        : undefined,
    [client, targetWorkspaceCwd],
  );
  // 【補足】preparing: ensureRuntime（ランタイムの起動/準備）実行中か。prepareError: 準備時のエラー。
  const [preparing, setPreparing] = useState(false);
  const [prepareError, setPrepareError] = useState<Error>();
  // 【補足】デーモンが分割モードに対応しているか（capabilities.features にフラグがあるか）。
  // `=== true` で比較しているのは、capabilities 未取得時の undefined を false 扱いにするため。
  const splitRuntimeAvailable =
    capabilities?.features.includes('workspace_skills_config_runtime') === true;
  const legacyWorkspaceMismatch =
    requestedWorkspaceCwd !== undefined &&
    requestedWorkspaceCwd !== workspaceCwd;
  const loadConfig = useCallback(() => {
    if (!splitRuntimeAvailable) {
      requireLegacyPrimary(legacyWorkspaceMismatch);
      return actions.loadSkillsStatus();
    }
    if (!workspaceClient) throw new Error('Workspace is unavailable.');
    return workspaceClient.workspaceConfigSkills();
  }, [
    actions,
    legacyWorkspaceMismatch,
    splitRuntimeAvailable,
    workspaceClient,
  ]);
  const loadRuntime = useCallback(() => {
    if (!workspaceClient) throw new Error('Workspace is unavailable.');
    return workspaceClient.workspaceRuntimeSkills();
  }, [workspaceClient]);
  // 【補足】config は呼び出し側の autoLoad 指定どおりに読み込む。runtime は自動読み込みせず、
  // ensureRuntime でランタイムを準備した後や監視で変化を検知した後に明示的に読み込む。
  const config = useDaemonResource(loadConfig, resourceOptions);
  const runtime = useDaemonResource(loadRuntime, {
    ...resourceOptions,
    autoLoad: false,
    enabled: resourceOptions.enabled !== false && splitRuntimeAvailable,
  });
  const reloadConfig = config.reload;
  const reloadRuntime = runtime.reload;
  // 【補足】最後に把握したランタイム状態（runtimeLive / runtimeEpoch / skills の state・revision）。
  // 下の監視 effect が最新状態と比較して、変化があれば再取得するための基準値になる。
  const [coordinatorStatus, setCoordinatorStatus] = useState<
    DaemonWorkspaceRuntimeStatus | undefined
  >();
  // 【補足】ワークスペースのランタイムを起動（または起動済みを確認）し、その後ランタイムの Skill 一覧を読み直す。
  // throwOnError=true なら呼び出し側に例外を投げ、false なら prepareError に記録して undefined を返す。
  // Skill 機能自体のエラー（capabilities.skills.error）もエラーとして扱う。
  const ensureRuntime = useCallback(
    async (options?: { throwOnError?: boolean }) => {
      if (!splitRuntimeAvailable || !workspaceClient) return undefined;
      setPreparing(true);
      setPrepareError(undefined);
      try {
        const prepared = await workspaceClient.ensureRuntime();
        setCoordinatorStatus(prepared);
        const capabilityError = prepared.capabilities?.skills?.error;
        if (capabilityError) {
          const error = new Error(capabilityError.message);
          if (options?.throwOnError) throw error;
          setPrepareError(error);
        }
        return await reloadRuntime();
      } catch (error) {
        if (options?.throwOnError) throw error;
        setPrepareError(
          error instanceof Error ? error : new Error(String(error)),
        );
        return undefined;
      } finally {
        setPreparing(false);
      }
    },
    [reloadRuntime, splitRuntimeAvailable, workspaceClient],
  );
  // 【補足】ランタイム状態の監視 effect（分割モードで、一度 ensureRuntime 済み = coordinatorStatus がある場合のみ）。
  // setTimeout の連鎖で 5 秒ごとに runtimeStatus() を取得し、基準値と比較する:
  //   1. 何も変わっておらず、Skill が ready でない、または ready でランタイム一覧も同エポックで取得済みなら何もしない。
  //   2. ランタイムが生きていてエポックが変わった（再起動した）→ 基準値を更新し ensureRuntime で準備し直す。
  //   3. Skill が ready になり、エポックも一致 → config と runtime を並列に読み直し、両方成功したら基準値を更新。
  //   4. それ以外（starting や error への遷移など）→ 基準値とエラーだけ更新。
  // 取得失敗時は前回の一覧を保持する。依存値が変わると effect が作り直され、cancelled で古いループを止める。
  useEffect(() => {
    if (
      !daemonAvailable ||
      !splitRuntimeAvailable ||
      !workspaceClient ||
      !coordinatorStatus
    ) {
      return;
    }
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const observe = async () => {
      try {
        const latest = await workspaceClient.runtimeStatus();
        if (cancelled) return;
        const currentSkills = coordinatorStatus.capabilities?.skills;
        const latestSkills = latest.capabilities?.skills;
        if (
          latest.runtimeLive === coordinatorStatus.runtimeLive &&
          latest.runtimeEpoch === coordinatorStatus.runtimeEpoch &&
          latestSkills?.state === currentSkills?.state &&
          latestSkills?.revision === currentSkills?.revision &&
          latestSkills?.runtimeEpoch === currentSkills?.runtimeEpoch &&
          (latestSkills?.state !== 'ready' ||
            (runtime.data?.initialized === true &&
              runtime.data.runtimeEpoch === latest.runtimeEpoch &&
              runtime.error === undefined))
        ) {
          return;
        }
        const applyLatest = () => {
          setCoordinatorStatus(latest);
          setPrepareError(
            latestSkills?.error
              ? new Error(latestSkills.error.message)
              : undefined,
          );
        };
        if (
          latest.runtimeLive &&
          latest.runtimeEpoch !== coordinatorStatus.runtimeEpoch
        ) {
          applyLatest();
          await ensureRuntime();
        } else if (
          latestSkills?.state === 'ready' &&
          latestSkills.runtimeEpoch === latest.runtimeEpoch
        ) {
          const [configStatus, runtimeStatus] = await Promise.all([
            reloadConfig(),
            reloadRuntime(),
          ]);
          if (!cancelled && configStatus && runtimeStatus) applyLatest();
        } else {
          applyLatest();
        }
      } catch {
        // Keep the last known catalog on a transient status read failure.
        // 日本語: 一時的な状態取得の失敗時は、最後に分かっている一覧（カタログ）をそのまま保持する。
      } finally {
        if (!cancelled) timer = setTimeout(observe, RUNTIME_STATUS_POLL_MS);
      }
    };
    timer = setTimeout(observe, RUNTIME_STATUS_POLL_MS);
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [
    coordinatorStatus,
    daemonAvailable,
    ensureRuntime,
    reloadConfig,
    reloadRuntime,
    runtime.data?.initialized,
    runtime.data?.runtimeEpoch,
    runtime.error,
    splitRuntimeAvailable,
    workspaceClient,
  ]);
  // 【補足】ランタイムの Skill 一覧が「現在のランタイム世代と一致する最新のもの」かどうか。
  // true のときだけ config と runtime をマージし、古いランタイムの情報を混ぜないようにする。
  const runtimeCurrent =
    splitRuntimeAvailable &&
    coordinatorStatus?.capabilities?.skills?.state === 'ready' &&
    coordinatorStatus.capabilities.skills.runtimeEpoch ===
      coordinatorStatus.runtimeEpoch &&
    runtime.data?.initialized === true &&
    runtime.data.runtimeEpoch === coordinatorStatus.runtimeEpoch;
  // 【補足】表示用の Skill 一覧のマージ:
  //   - 名前（大文字小文字を無視）で runtime 側を Map 化し、config 側の各 Skill に対応する live 情報を重ねる。
  //     スプレッド `{ ...live, ...configured }` は後勝ちなので、同名プロパティは config 側が優先される。
  //     installedPath だけは config 側に無ければ live 側の値を使う。
  //   - config に無く runtime にだけある Skill（拡張機能由来など【推測】）は末尾に追加する。
  const skills = useMemo(() => {
    const configSkills = config.data?.skills ?? [];
    if (!runtimeCurrent) return configSkills;
    const runtimeByName = new Map(
      (runtime.data?.skills ?? []).map((skill) => [
        skill.name.toLowerCase(),
        skill,
      ]),
    );
    const merged = configSkills.map((configured) => {
      const live = runtimeByName.get(configured.name.toLowerCase());
      if (!live) return configured;
      runtimeByName.delete(configured.name.toLowerCase());
      return {
        ...live,
        ...configured,
        installedPath: configured.installedPath ?? live.installedPath,
      };
    });
    return [...merged, ...runtimeByName.values()];
  }, [config.data?.skills, runtime.data?.skills, runtimeCurrent]);
  const reload = useCallback(async () => {
    if (!splitRuntimeAvailable) return await reloadConfig();
    const [configStatus, runtimeStatus] = await Promise.all([
      reloadConfig(),
      ensureRuntime(),
    ]);
    return runtimeStatus ?? configStatus;
  }, [ensureRuntime, reloadConfig, splitRuntimeAvailable]);
  // 【補足】設定・拡張機能・Skill のいずれの変更イベントでも Skill 一覧が変わり得るので、
  // 3 つのバージョン番号の合計を監視対象にする（どれかが増えれば合計も変わる）。
  const signals = useDaemonWorkspaceEventSignals();
  const version = signals
    ? signals.settingsVersion +
      signals.extensionsVersion +
      signals.skillsVersion
    : undefined;
  useWorkspaceEventReload(version, reloadConfig, config.data !== undefined);
  useWorkspaceEventReload(version, reloadRuntime, runtime.data !== undefined);
  // 【補足】変更系操作（setEnabled / install / remove）は、分割モードでは設定を書き換えた後に
  // ensureRuntime() でランタイムへ反映させ、一覧も読み直す。global スコープはワークスペースに依存しないので
  // client（デーモン全体のクライアント）で、workspace スコープは workspaceClient で実行する。
  return {
    data: config.data ?? runtime.data,
    status: config.data ?? runtime.data,
    configStatus: config.data,
    runtimeStatus: runtime.data,
    skills,
    loading: config.loading || (preparing && config.data === undefined),
    preparing,
    error:
      config.error ??
      (splitRuntimeAvailable ? (prepareError ?? runtime.error) : undefined),
    reload,
    reloadConfig,
    reloadRuntime,
    ensureRuntime,
    setEnabled: async (
      skillName: string,
      enabled: boolean,
      opts?: { clientId?: string },
    ) => {
      if (!splitRuntimeAvailable) {
        requireLegacyPrimary(legacyWorkspaceMismatch);
        return await actions.setWorkspaceSkillEnabled(skillName, enabled);
      }
      if (!workspaceClient) throw new Error('Workspace is unavailable.');
      const result = await workspaceClient.setWorkspaceConfigSkillEnabled(
        skillName,
        enabled,
        opts,
      );
      await ensureRuntime();
      return result;
    },
    install: async (request: DaemonSkillInstallRequest) => {
      if (!splitRuntimeAvailable) {
        requireLegacyPrimary(legacyWorkspaceMismatch);
        return await actions.installWorkspaceSkill(request);
      }
      let result;
      if (request.scope === 'global') {
        result = await client.installWorkspaceConfigSkill({
          ...request,
          scope: 'global',
        });
      } else {
        if (!workspaceClient) throw new Error('Workspace is unavailable.');
        result = await workspaceClient.installWorkspaceConfigSkill({
          ...request,
          scope: 'workspace',
        });
      }
      await ensureRuntime();
      return result;
    },
    // 【補足】アーカイブ（zip 等【推測】）からのインストール。'skill_archive_install' 対応デーモンのみ。
    // lookupInstallAttempt は試行 ID でインストールの進行状況を問い合わせる（5 秒タイムアウト）。
    installArchive: async (
      request: DaemonSkillArchiveInstallRequest,
      scope: DaemonSkillScope,
    ) => {
      if (!capabilities?.features.includes('skill_archive_install'))
        throw new Error('Native Skill archive installation is unavailable.');
      if (scope === 'global')
        return client.installWorkspaceConfigSkillArchive(request);
      if (!workspaceClient) throw new Error('Workspace is unavailable.');
      return workspaceClient.installWorkspaceConfigSkillArchive(request);
    },
    lookupInstallAttempt: async (
      scope: DaemonSkillScope,
      attemptId: string,
    ) => {
      if (scope === 'global')
        return client.getWorkspaceSkillInstallAttempt(attemptId, {
          timeoutMs: 5_000,
        });
      if (!workspaceClient) throw new Error('Workspace is unavailable.');
      return workspaceClient.getWorkspaceSkillInstallAttempt(attemptId, {
        timeoutMs: 5_000,
      });
    },
    remove: async (skillName: string, scope: 'workspace' | 'global') => {
      if (!splitRuntimeAvailable) {
        requireLegacyPrimary(legacyWorkspaceMismatch);
        return await actions.deleteWorkspaceSkill(skillName, scope);
      }
      let result;
      if (scope === 'global') {
        result = await client.deleteWorkspaceConfigSkill(skillName, scope);
      } else {
        if (!workspaceClient) throw new Error('Workspace is unavailable.');
        result = await workspaceClient.deleteWorkspaceConfigSkill(
          skillName,
          scope,
        );
      }
      await ensureRuntime();
      return result;
    },
  };
}
