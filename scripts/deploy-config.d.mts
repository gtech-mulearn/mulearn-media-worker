export declare const DEPLOY_CONFIG: string;
export declare const BUCKET_NAME: RegExp;
export declare const WORKER_NAME: RegExp;
export declare const EXAMPLE_PREFIX: string;
export declare function isExample(name: unknown): boolean;
export declare function resolveBucket(env: string, bucket: string, configText?: string): string;
export declare function resolveWorkerName(env: string, workerName: string, configText?: string): string;
export declare function writeDeployConfig(
  env: string,
  bucket: string,
  workerName: string,
): { bucket: string; workerName: string };
