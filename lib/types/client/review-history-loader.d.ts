import type { SessionBinding } from '@deepseek-ai/dsh-api-session-controller/client';
import { type RecordedResult } from '../change-types.ts';
import type { FileReviewRemote } from './file-review-model.ts';
import type { SessionRoot } from './session-changes.ts';
/** Load only as far back as a reset allows, or a bounded number of ordinary pages. */
export declare function loadReviewPages(binding: SessionBinding, boundarySeq: number | undefined, signal: AbortSignal): Promise<void>;
/** Only the ordered unique root IDs are part of the Host request. */
export declare function recordedRootsKey(roots: readonly SessionRoot[]): string;
/** Publish only a complete set of batches, retaining Host order within each root. */
export declare function loadRecordedChanges(remote: Pick<FileReviewRemote, 'recorded'>, rootCallIds: readonly string[], signal: AbortSignal): Promise<RecordedResult | undefined>;
//# sourceMappingURL=review-history-loader.d.ts.map