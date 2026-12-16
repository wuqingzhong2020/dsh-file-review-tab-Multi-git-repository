import { type FileReviewFileState, type FileReviewRequest, type FileReviewResult } from '../change-types.ts';
import { type FlatChange } from './file-review-model.ts';
/** A recorded hunk can replace a provisional one without changing the hunk count. */
export declare function sameReviewChanges(previous: readonly FlatChange[], next: readonly FlatChange[]): boolean;
/** Only read-only inspection can be split. Keep each file's complete hunk sequence together. */
export declare function inspectReviewChanges(items: readonly FlatChange[], inspect: (request: FileReviewRequest) => Promise<FileReviewResult>, signal: AbortSignal): Promise<Map<string, FileReviewFileState>>;
//# sourceMappingURL=review-file-status.d.ts.map