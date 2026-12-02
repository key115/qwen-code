/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 「ゴール（goal）」機能で、現在実行中のターンがどのゴール許可（GoalTurnPermit:
// ゴールの期待バージョン＋ turnId）の下で動いているかを、非同期呼び出しの連鎖をまたいで暗黙に伝えるための入れ物。
// AsyncLocalStorage は Node.js の機能で、Java の ThreadLocal に相当するものを async/await の流れ単位で実現する。
// `goalTurnContext.run(permit, fn)` の中で呼ばれた処理（await の先も含む）からは `getStore()` で permit を取り出せる。
// `exit(fn)` はその文脈を外して実行する（ゴール外の処理にゴール許可が漏れないようにする）。
// 設定側: packages/cli/src/acp-integration/session/Session.ts、packages/core/src/core/coreToolScheduler.ts。
// 読み取り側: goal-tools.ts / goal-tool-result-provenance.ts / tools/agent/agent.ts。
import { AsyncLocalStorage } from 'node:async_hooks';
import type { GoalTurnPermit } from './goal-protocol.js';

export const goalTurnContext = new AsyncLocalStorage<GoalTurnPermit>();
