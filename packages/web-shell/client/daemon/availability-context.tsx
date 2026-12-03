// 【補足】このファイルの役割: 汎用のサービス可用性（service availability）コンテキスト/フックを、
// デーモン用の型（DaemonAvailability / DaemonAvailabilityState）に絞り込んで再公開する薄いラッパー。
// 実体は ../utils/service-availability.ts にあり、WorkspaceSessionProvider.tsx や
// TerminalPanel.tsx などがデーモンの接続状態を参照するために使う。
import type { Context } from 'react';
import {
  ServiceAvailabilityContext,
  useServiceAvailability,
  useServiceAvailabilityController,
} from '../utils/service-availability.js';
import type {
  DaemonAvailability,
  DaemonAvailabilityState,
} from './availability.js';

// 【補足】`as unknown as` は TypeScript の二段キャスト。互換性のない型同士を強制的に変換するため、
// 一度 unknown を経由する（Java のキャストと違い実行時チェックは一切ない）。
export const DaemonAvailabilityContext =
  ServiceAvailabilityContext as unknown as Context<
    DaemonAvailability | undefined
  >;

export function useDaemonAvailabilityController():
  | DaemonAvailability
  | undefined {
  return useServiceAvailabilityController() as DaemonAvailability | undefined;
}

export function useDaemonAvailability(): DaemonAvailabilityState {
  return useServiceAvailability();
}
