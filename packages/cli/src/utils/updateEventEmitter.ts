/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { EventEmitter } from 'node:events';

/**
 * A shared event emitter for application-wide communication
 * between decoupled parts of the CLI.
 *
 * 日本語
 * CLI の独立した各部分が、アプリケーション全体でやり取りするために共有するイベントエミッター。
 */
export const updateEventEmitter = new EventEmitter();
