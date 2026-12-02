/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: local-control ディレクトリのバレル（barrel）モジュール。
// 認証情報ストア（credentials.ts）、リスナー識別（listener-identity.ts）、LAN インターフェース
// 列挙（lan-interfaces.ts）、Local Control サービス本体（service.ts）の公開 API をまとめて再エクスポートする。
// server.ts / run-qwen-serve.ts がここから import する。`type X` 付きの再エクスポートは型のみで、
// コンパイル後の JavaScript には残らない（verbatimModuleSyntax 設定下で必要な書き方）。
// 【補足】Local Control: デーモンを LAN 上のスマートフォン等からペアリングして操作するための
// 専用リスナー（primary リスナーとは別ポート・別認証）を有効化/無効化する機能。
export {
  CredentialStore,
  singleTokenCredentials,
  type DesktopRelayCredentialClaim,
  type ListenerScopedCredentials,
} from './credentials.js';
export {
  listenerIdentityOf,
  listenerIdentityOfSocket,
  tagListener,
  type ListenerIdentity,
  type ListenerKind,
} from './listener-identity.js';
export {
  AmbiguousLanInterfaceError,
  listLanCandidates,
  NoLanInterfaceError,
  UnknownLanInterfaceError,
  type LanCandidate,
} from './lan-interfaces.js';
export {
  LocalControlService,
  type LocalControlEnableOptions,
  type LocalControlServiceDeps,
  type LocalControlStatus,
} from './service.js';
