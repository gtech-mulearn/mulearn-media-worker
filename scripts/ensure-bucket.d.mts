export declare const BUCKET_NOT_FOUND: number;
export declare const BUCKET_ALREADY_OWNED: number;
export declare const BUCKET_RECREATION_BLOCKED: number;
export declare const MAX_RECREATE_WAIT_MS: number;
export declare function blockedUntil(output: string): Date | null;
export declare class BucketError extends Error {}
export interface WranglerResult {
  status: number | null;
  output: string;
}
export declare function ensureBucket(
  name: string,
  options?: {
    dryRun?: boolean;
    run?: (args: string[]) => WranglerResult;
    log?: (message: string) => void;
    sleep?: (ms: number) => void;
    now?: () => number;
  },
): "exists" | "created" | "missing";
