/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 成果物ライブラリ画面（ManagedArtifactLibraryPage.tsx）の UI 文言を
// 英語・中国語・ロシア語で定義する i18n 辞書。client/i18n.tsx が各言語の辞書へスプレッドで合成する。
// トランスクリプト用ビルドでは vite.lib.config.ts により
// managed-artifact-library-messages.transcript-stub.ts（空オブジェクト）へ差し替えられる。
// キーは 'managed.artifactLibrary.*' で、3 言語でキー集合を揃える必要がある。
export const ARTIFACT_LIBRARY_MESSAGES_EN: Record<string, string> = {
  'managed.artifactLibrary.title': 'Artifact library',
  'managed.artifactLibrary.description':
    'Artifacts produced across this workspace’s sessions, newest first.',
  'managed.artifactLibrary.empty':
    'No artifacts have been produced in this workspace yet.',
  'managed.artifactLibrary.unavailable':
    'The artifact library is not available on this server.',
  'managed.artifactLibrary.workspaceGone':
    'This workspace is no longer available to your account.',
  'managed.artifactLibrary.loadFailed': 'Could not load the artifact library:',
  'managed.artifactLibrary.unavailableBadge': 'Unavailable',
  'managed.artifactLibrary.sessionFallback': 'Session',
  'managed.artifactLibrary.refresh': 'Refresh',
  'managed.artifactLibrary.close': 'Close',
};

export const ARTIFACT_LIBRARY_MESSAGES_ZH: Record<string, string> = {
  'managed.artifactLibrary.title': '产物库',
  'managed.artifactLibrary.description':
    '此工作区各会话产出的产物，按最新优先排列。',
  'managed.artifactLibrary.empty': '此工作区还没有产出产物。',
  'managed.artifactLibrary.unavailable': '此服务器不支持产物库。',
  'managed.artifactLibrary.workspaceGone': '此工作区已不再对你的账户可用。',
  'managed.artifactLibrary.loadFailed': '无法加载产物库：',
  'managed.artifactLibrary.unavailableBadge': '不可用',
  'managed.artifactLibrary.sessionFallback': '会话',
  'managed.artifactLibrary.refresh': '刷新',
  'managed.artifactLibrary.close': '关闭',
};

export const ARTIFACT_LIBRARY_MESSAGES_RU: Record<string, string> = {
  'managed.artifactLibrary.title': 'Библиотека артефактов',
  'managed.artifactLibrary.description':
    'Артефакты, созданные в сессиях этого Workspace, новые сверху.',
  'managed.artifactLibrary.empty': 'В этом Workspace ещё нет артефактов.',
  'managed.artifactLibrary.unavailable':
    'Библиотека артефактов недоступна на этом сервере.',
  'managed.artifactLibrary.workspaceGone':
    'Этот Workspace больше недоступен вашей учётной записи.',
  'managed.artifactLibrary.loadFailed':
    'Не удалось загрузить библиотеку артефактов:',
  'managed.artifactLibrary.unavailableBadge': 'Недоступно',
  'managed.artifactLibrary.sessionFallback': 'Сессия',
  'managed.artifactLibrary.refresh': 'Обновить',
  'managed.artifactLibrary.close': 'Закрыть',
};
