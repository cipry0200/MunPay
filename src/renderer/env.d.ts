/// <reference types="vite/client" />

import type { WindowApi } from '@shared/ipc-contracts';

declare global {
  interface Window {
    readonly api: WindowApi;
  }
}

export {};
