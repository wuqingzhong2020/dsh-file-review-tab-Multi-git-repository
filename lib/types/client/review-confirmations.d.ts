import type { SessionFileChange, TurnFileChanges } from './session-changes.ts';
/** Identify the complete recorded turn, independent of repository filtering. */
export declare function turnConfirmationRevision(turn: TurnFileChanges): string;
export declare function fileConfirmationRevision(turn: TurnFileChanges, file: SessionFileChange): string;
export declare function isFileConfirmed(fullTurn: TurnFileChanges, file: SessionFileChange, confirmed: ReadonlyMap<number, string>): boolean;
export declare function isTurnConfirmed(turn: TurnFileChanges, confirmed: ReadonlyMap<number, string>, fullTurn?: TurnFileChanges): boolean;
export declare function pendingTurnChanges(turns: readonly TurnFileChanges[], confirmed: ReadonlyMap<number, string>): readonly TurnFileChanges[];
interface ConfirmationStorage {
    subscribe?(listener: () => void): () => void;
    hasError?(): boolean;
    getItem(key: string): string | null;
    setItem(key: string, value: string): void;
}
export interface ReviewConfirmationSnapshot {
    readonly confirmed: ReadonlyMap<number, string>;
    readonly storageError: boolean;
}
export declare function parseConfirmations(raw: string): ReadonlyMap<number, string>;
/** Apply only this window's changed paths. Removing its last decision need not remove the whole turn. */
export declare function mergeConfirmations(before: string, after: string, latest: string): string;
/** Session-local review decisions; confirming never writes project files or Git. */
export declare class ReviewConfirmationStore {
    private snapshot;
    private readonly listeners;
    private readonly storage;
    private readonly key;
    constructor(storage?: ConfirmationStorage, key?: string);
    getSnapshot: () => ReviewConfirmationSnapshot;
    subscribe: (listener: () => void) => (() => void);
    setConfirmed(turn: TurnFileChanges, confirm: boolean, fullTurn?: TurnFileChanges): boolean;
}
export declare function confirmationStoreFor(sessionId: string): ReviewConfirmationStore;
export {};
//# sourceMappingURL=review-confirmations.d.ts.map