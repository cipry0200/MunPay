/**
 * Dedicated `worker_threads` worker for non-blocking CSV statement preview & matching.
 * Uses pure `matchStatementPreviewFromContent` (zero Electron / SQLite dependencies).
 */

import { parentPort, workerData } from 'node:worker_threads';
import type { StatementCsvImportPreview, StatementImportProgressEvent } from '../../shared/types';
import {
  matchStatementPreviewFromContent,
  type MatchStatementPreviewInput
} from './statement-matcher';

export type StatementWorkerMessage =
  | { type: 'progress'; event: StatementImportProgressEvent }
  | { type: 'result'; preview: StatementCsvImportPreview }
  | { type: 'error'; message: string };

type WorkerPayload = Omit<MatchStatementPreviewInput, 'onProgress'>;

function runPayload(payload: WorkerPayload): void {
  if (!parentPort) return;
  try {
    const preview = matchStatementPreviewFromContent({
      ...payload,
      onProgress: (event) => {
        parentPort?.postMessage({ type: 'progress', event } satisfies StatementWorkerMessage);
      }
    });
    parentPort.postMessage({ type: 'result', preview } satisfies StatementWorkerMessage);
  } catch (err) {
    parentPort.postMessage({
      type: 'error',
      message: err instanceof Error ? err.message : String(err)
    } satisfies StatementWorkerMessage);
  }
}

if (parentPort) {
  if (workerData) {
    runPayload(workerData as WorkerPayload);
  } else {
    parentPort.once('message', (payload: WorkerPayload) => {
      runPayload(payload);
    });
  }
}
