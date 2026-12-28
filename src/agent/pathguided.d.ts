declare module '@pathguided/modulator/detectors' {
  export const BUILTIN_DETECTORS: readonly {
    name: string;
    run(event: Record<string, unknown>, state?: { history: readonly object[] }): { matched: boolean };
  }[];
}
