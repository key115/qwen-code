/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: セッション間メッセージング（peer messaging）の状態を
// React コンポーネントツリーへ配る React Context を定義する。
// - PeerMessagingContext: peer-messaging.ts の PeerMessaging インスタンス（受信箱=inbox を持つ）
// - PeerInboxFailureContext: inbox のバインドに最終的に失敗した理由
// Provider は packages/cli/src/ui/startInteractiveUI.tsx で設定され、
// AppContainer.tsx や ui/hooks/slashCommandProcessor.ts が usePeerMessaging() 等で参照する。
// （React Context は Java でいう「スレッドローカル/DI コンテナから取り出す共有オブジェクト」に近い仕組み）

import { createContext, useContext } from 'react';
import type { PeerInboxStartFailure } from '@qwen-code/qwen-code-core';
import type { PeerMessaging } from './peer-messaging.js';

// 【補足】既定値 null は「Provider が無い=機能オフ、またはまだ準備できていない」を意味する。
export const PeerMessagingContext = createContext<PeerMessaging | null>(null);
export const usePeerMessaging = () => useContext(PeerMessagingContext);

/**
 * Why this session has no inbox although cross-session messaging is on.
 *
 * Null while the inbox is still binding, when it bound, and when the
 * feature is off; set once the bind has failed for good. Kept apart from
 * the inbox itself so a null inbox can be told apart from a failed one.
 *
 * 日本語
 * セッション間メッセージングが有効なのに、このセッションが受信箱（inbox）を持たない理由。
 *
 * inbox がまだバインド中のとき、バインドに成功したとき、機能がオフのときは null。
 * バインドが最終的に失敗した時点で値がセットされる。inbox 本体とは別の Context に
 * 分けてあるのは、「inbox が null（未準備/オフ）」と「失敗した」を区別できるようにするため。
 */
export const PeerInboxFailureContext =
  createContext<PeerInboxStartFailure | null>(null);
export const usePeerInboxFailure = () => useContext(PeerInboxFailureContext);
