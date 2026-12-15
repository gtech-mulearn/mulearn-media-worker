import { describe, expect, it } from "vitest";
import { resolveBucket, resolveWorkerName } from "../scripts/deploy-config.mjs";
import { blockedUntil, BucketError, ensureBucket, type WranglerResult } from "../scripts/ensure-bucket.mjs";

// Real wrangler 4.160 output (shortened), as seen on the command line.
const NOT_FOUND =
  "\x1b[31mX \x1b[41;31m[\x1b[41;97mERROR\x1b[41;31m]\x1b[0m \x1b[1mA request to the Cloudflare API " +
  "(/accounts/abc/r2/buckets/b) failed.\x1b[0m\n\n  The specified bucket does not exist. [code: 10006]\n";
const ALREADY_OWNED =
  "X [ERROR] A request to the Cloudflare API (/accounts/abc/r2/buckets) failed.\n" +
  "  The bucket you tried to create already exists, and you own it. [code: 10004]\n";
const NOT_LOGGED_IN =
  "X [ERROR] In a non-interactive environment, it's necessary to set a CLOUDFLARE_API_TOKEN environment variable for wrangler to work.\n";
const TWO_ACCOUNTS = "X [ERROR] More than one account available but unable to select one in non-interactive mode.\n";
// Real wrangler 4.160 output after deleting a bucket and creating it again at once.
const BLOCKED = (until: string) =>
  "Creating bucket 'mulearn-media-dev'...\nX [ERROR] A request to the Cloudflare API (/accounts/abc/r2/buckets) failed.\n" +
  `Bucket was deleted at 2026-12-12T12:15:35.424Z; same-name recreation is blocked until ${until} [code: 10073]\n`;
const AUTH_ERROR = "X [ERROR] A request to the Cloudflare API failed.\n  Authentication error [code: 10000]\n";

/** A fake wrangler: answers each call from `answers` in order and records the calls. */
function fakeWrangler(...answers: WranglerResult[]) {
  const calls: string[][] = [];
  const run = (args: string[]) => {
    calls.push(args);
    const next = answers.shift();
    if (!next) throw new Error(`unexpected wrangler call: ${args.join(" ")}`);
    return next;
  };
  return { run, calls };
}

const ok = (output = ""): WranglerResult => ({ status: 0, output });
const failed = (output: string): WranglerResult => ({ status: 1, output });
const quiet = () => {};

describe("ensureBucket", () => {
  it("does nothing when the bucket exists", () => {
    const w = fakeWrangler(ok('{"name":"mulearn-media-dev"}'));
    expect(ensureBucket("mulearn-media-dev", { run: w.run, log: quiet })).toBe("exists");
    expect(w.calls).toEqual([["r2", "bucket", "info", "mulearn-media-dev", "--json"]]);
  });

  it("creates the bucket when it does not exist (coloured wrangler output)", () => {
    const w = fakeWrangler(failed(NOT_FOUND), ok("Created bucket 'new-bucket'"));
    expect(ensureBucket("new-bucket", { run: w.run, log: quiet })).toBe("created");
    expect(w.calls).toEqual([
      ["r2", "bucket", "info", "new-bucket", "--json"],
      ["r2", "bucket", "create", "new-bucket"],
    ]);
  });

  it("never creates anything in a dry run", () => {
    const w = fakeWrangler(failed(NOT_FOUND));
    const logs: string[] = [];
    expect(ensureBucket("new-bucket", { dryRun: true, run: w.run, log: (m) => logs.push(m) })).toBe("missing");
    expect(w.calls).toHaveLength(1);
    expect(logs.join("\n")).toContain("would create");
  });

  it("still checks an existing bucket in a dry run", () => {
    const w = fakeWrangler(ok());
    expect(ensureBucket("mulearn-media-dev", { dryRun: true, run: w.run, log: quiet })).toBe("exists");
  });

  it("accepts a bucket created by someone else between check and create", () => {
    const w = fakeWrangler(failed(NOT_FOUND), failed(ALREADY_OWNED));
    expect(ensureBucket("new-bucket", { run: w.run, log: quiet })).toBe("exists");
  });

  it.each([
    ["not logged in", NOT_LOGGED_IN],
    ["several accounts, none chosen", TWO_ACCOUNTS],
    ["authentication error", AUTH_ERROR],
    ["no output at all", ""],
  ])("stops (and creates nothing) when the check fails: %s", (_label, output) => {
    const w = fakeWrangler(failed(output));
    expect(() => ensureBucket("mulearn-media-dev", { run: w.run, log: quiet })).toThrow(BucketError);
    expect(w.calls).toHaveLength(1);
  });

  it("stops when wrangler cannot be started", () => {
    const w = fakeWrangler({ status: null, output: "spawn ENOENT" });
    expect(() => ensureBucket("mulearn-media-dev", { run: w.run, log: quiet })).toThrow(/Could not check/);
    expect(w.calls).toHaveLength(1);
  });

  it("shows wrangler's reason when the check fails", () => {
    const w = fakeWrangler(failed(TWO_ACCOUNTS));
    expect(() => ensureBucket("mulearn-media-dev", { run: w.run, log: quiet })).toThrow(/More than one account/);
  });

  it("stops when creating fails for another reason", () => {
    const w = fakeWrangler(failed(NOT_FOUND), failed(AUTH_ERROR));
    expect(() => ensureBucket("new-bucket", { run: w.run, log: quiet })).toThrow(/Could not create R2 bucket "new-bucket"[\s\S]*Authentication error/);
  });

  it("does not treat 'not found' text without the code as a missing bucket", () => {
    // e.g. a worker or account that does not exist: never create a bucket for that.
    const w = fakeWrangler(failed("X [ERROR] Account not found [code: 7003]"));
    expect(() => ensureBucket("mulearn-media-dev", { run: w.run, log: quiet })).toThrow(BucketError);
    expect(w.calls).toHaveLength(1);
  });

  describe("a name held after a recent delete (code 10073)", () => {
    const T0 = Date.parse("2026-12-12T12:15:40.000Z");

    it("reads the time the name is free again", () => {
      expect(blockedUntil(BLOCKED("2026-12-12T12:16:35.424Z"))?.toISOString()).toBe("2026-12-12T12:16:35.424Z");
      expect(blockedUntil("no time here")).toBeNull();
    });

    it("waits out a short hold once, then creates the bucket", () => {
      const w = fakeWrangler(failed(NOT_FOUND), failed(BLOCKED("2026-12-12T12:16:35.424Z")), ok());
      const waits: number[] = [];
      const result = ensureBucket("mulearn-media-dev", { run: w.run, log: quiet, now: () => T0, sleep: (ms) => waits.push(ms) });
      expect(result).toBe("created");
      expect(waits).toHaveLength(1);
      expect(waits[0]).toBeGreaterThanOrEqual(55_424); // until the hold ends (+2 s margin)
      expect(waits[0]).toBeLessThanOrEqual(57_424);
      expect(w.calls.filter((c) => c[2] === "create")).toHaveLength(2);
    });

    it("retries at once when the hold has already ended", () => {
      const w = fakeWrangler(failed(NOT_FOUND), failed(BLOCKED("2026-12-12T12:15:00.000Z")), ok());
      const waits: number[] = [];
      expect(ensureBucket("mulearn-media-dev", { run: w.run, log: quiet, now: () => T0, sleep: (ms) => waits.push(ms) })).toBe("created");
      expect(waits).toEqual([]);
    });

    it("does not wait for a long hold; says when to try again", () => {
      const w = fakeWrangler(failed(NOT_FOUND), failed(BLOCKED("2026-12-12T13:00:00.000Z")));
      const waits: number[] = [];
      expect(() => ensureBucket("mulearn-media-dev", { run: w.run, log: quiet, now: () => T0, sleep: (ms) => waits.push(ms) }))
        .toThrow(/deleted recently.*until 2026-12-12T13:00:00.000Z.*Run the deploy again/s);
      expect(waits).toEqual([]);
      expect(w.calls.filter((c) => c[2] === "create")).toHaveLength(1);
    });

    it("does not wait when the time cannot be read", () => {
      const w = fakeWrangler(failed(NOT_FOUND), failed("X [ERROR] blocked [code: 10073]"));
      const waits: number[] = [];
      expect(() => ensureBucket("mulearn-media-dev", { run: w.run, log: quiet, now: () => T0, sleep: (ms) => waits.push(ms) }))
        .toThrow(/deleted recently.*for a short time/s);
      expect(waits).toEqual([]);
    });

    it("retries only once: a second failure is reported", () => {
      const w = fakeWrangler(failed(NOT_FOUND), failed(BLOCKED("2026-12-12T12:15:41.000Z")), failed(BLOCKED("2026-12-12T12:15:50.000Z")));
      expect(() => ensureBucket("mulearn-media-dev", { run: w.run, log: quiet, now: () => T0, sleep: () => {} }))
        .toThrow(/Could not create R2 bucket "mulearn-media-dev"[\s\S]*10073/);
      expect(w.calls.filter((c) => c[2] === "create")).toHaveLength(2);
    });

    it("accepts a bucket someone else made during the wait", () => {
      const w = fakeWrangler(failed(NOT_FOUND), failed(BLOCKED("2026-12-12T12:15:41.000Z")), failed(ALREADY_OWNED));
      expect(ensureBucket("mulearn-media-dev", { run: w.run, log: quiet, now: () => T0, sleep: () => {} })).toBe("exists");
    });
  });

  it("refuses an example bucket name before calling wrangler", () => {
    const w = fakeWrangler();
    expect(() => ensureBucket("example-media-dev", { run: w.run, log: quiet })).toThrow(/example name/);
    expect(w.calls).toHaveLength(0);
  });

  it.each(["", "ab", "Has-Capitals", "-leading", "trailing-", "under_score", "a".repeat(64), "with space"])(
    "refuses the invalid name %j before calling wrangler",
    (name) => {
      const w = fakeWrangler();
      expect(() => ensureBucket(name, { run: w.run, log: quiet })).toThrow(/not a valid R2 bucket name/);
      expect(w.calls).toHaveLength(0);
    },
  );
});

const TOML = (dev: string, prodName: string, prodBucket: string) => `
name = "${dev.split("|")[0]}"
main = "src/index.ts"
[[r2_buckets]]
binding = "BUCKET"
bucket_name = "${dev.split("|")[1]}"
[env.production]
name = "${prodName}"
[[env.production.r2_buckets]]
binding = "BUCKET"
bucket_name = "${prodBucket}"
`;
const EXAMPLES = TOML("example-media-worker|example-media-dev", "example-media-worker-prod", "example-media-prod");
const REAL = TOML("real-worker|real-bucket-dev", "real-worker-prod", "real-bucket-prod");

describe("resolveBucket / resolveWorkerName (the names checked are the names deployed)", () => {
  it("the committed wrangler.toml only holds example names, so a real one must be given", () => {
    expect(() => resolveBucket("", "")).toThrow(/Set R2_BUCKET: .*example R2 bucket name "example-media-dev"/);
    expect(() => resolveBucket("production", "")).toThrow(/Set R2_BUCKET: .*example R2 bucket name "example-media-prod"/);
    expect(() => resolveWorkerName("", "")).toThrow(/Set WORKER_NAME: .*example worker name "example-media-worker"/);
    expect(() => resolveWorkerName("production", "")).toThrow(/Set WORKER_NAME/);
  });

  it("uses the given names", () => {
    expect(resolveBucket("", "my-bucket")).toBe("my-bucket");
    expect(resolveBucket("dev", "my-bucket", EXAMPLES)).toBe("my-bucket");
    expect(resolveWorkerName("production", "my-worker-prod")).toBe("my-worker-prod");
  });

  it("uses real names written in wrangler.toml when none is given", () => {
    expect(resolveBucket("", "", REAL)).toBe("real-bucket-dev");
    expect(resolveBucket("production", "", REAL)).toBe("real-bucket-prod");
    expect(resolveWorkerName("", "", REAL)).toBe("real-worker");
    expect(resolveWorkerName("production", "", REAL)).toBe("real-worker-prod");
  });

  it("refuses an example name even when it is given on purpose", () => {
    expect(() => resolveBucket("", "example-media-dev", REAL)).toThrow(/is an example name/);
    expect(() => resolveWorkerName("", "example-media-worker", REAL)).toThrow(/is an example name/);
  });

  it("refuses invalid names and an unknown environment", () => {
    expect(() => resolveBucket("", "Bad_Name")).toThrow(/not a valid R2 bucket name/);
    expect(() => resolveWorkerName("", "Bad Name")).toThrow(/not a valid worker name/);
    expect(() => resolveWorkerName("", "-leading")).toThrow(/not a valid worker name/);
    expect(() => resolveBucket("staging", "x-bucket")).toThrow(/no \[env.staging\] section/);
  });

  it("refuses a wrangler.toml section with no name", () => {
    const noName = REAL.replace('name = "real-worker-prod"\n', "");
    expect(() => resolveWorkerName("production", "", noName)).toThrow(/Set WORKER_NAME: .*has no worker name/);
  });
});
