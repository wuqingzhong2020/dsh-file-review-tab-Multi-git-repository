/** Keep a collapsed file's heading visible without moving the sidebar shell. */
export declare function useFileCollapse(open: boolean, onToggle: () => void): {
    fileRef: import("react").MutableRefObject<HTMLLIElement | null>;
    headerRef: import("react").RefObject<HTMLDivElement>;
    collapse: () => void;
    toggle: () => void;
};
//# sourceMappingURL=use-file-collapse.d.ts.map