/**
 * Collects Bubilet Istanbul events from a non-datacenter (home) machine using
 * the honest BiPlan collector user agent, then imports and checkpoints them
 * into private GCP staging. Secrets are never printed to stdout or stderr.
 */
import { execFileSync, spawn } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const root = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_STAGING_URL = "https://biplan-staging-qqibpx7mgq-uc.a.run.app";
export const DEFAULT_GCP_PROJECT = "biplan-stg-efeblk";
export const DEFAULT_SYNC_TOKEN_SECRET = "biplan-staging-sync-token";

export function parseLocalBubiletArgs(argv = process.argv.slice(2), env = process.env) {
  const { values } = parseArgs({
    args: argv,
    options: {
      url: { type: "string", default: env.BIPLAN_URL ?? DEFAULT_STAGING_URL },
      project: { type: "string", default: env.BIPLAN_GCP_PROJECT ?? DEFAULT_GCP_PROJECT },
      account: { type: "string", default: env.GCLOUD_ACCOUNT ?? "" },
      "sync-secret": { type: "string", default: env.GCP_SYNC_TOKEN_SECRET ?? DEFAULT_SYNC_TOKEN_SECRET },
      "max-details": { type: "string", default: "2000" },
      "max-http": { type: "string", default: "6000" },
      "max-minutes": { type: "string", default: "40" },
      "discovery-pages": { type: "string", default: "20" },
      "import-only": { type: "boolean", default: false },
      "no-publish": { type: "boolean", default: false },
      "skip-restore": { type: "boolean", default: false },
    },
  });
  let origin;
  try {
    origin = new URL(values.url);
  } catch {
    throw new Error("BIPLAN_URL must be a valid HTTPS URL.");
  }
  if (origin.protocol !== "https:" || origin.origin !== values.url) {
    throw new Error("BIPLAN_URL must be an exact HTTPS origin without a path or trailing slash.");
  }
  for (const [name, min, max] of [
    ["max-details", 1, 10000],
    ["max-http", 10, 50000],
    ["max-minutes", 1, 120],
    ["discovery-pages", 1, 100],
  ]) {
    const num = Number(values[name]);
    if (!Number.isInteger(num) || num < min || num > max) {
      throw new Error(`Invalid --${name}: expected integer ${min}-${max}.`);
    }
  }
  return {
    origin: values.url,
    project: values.project,
    account: values.account.trim(),
    syncSecret: values["sync-secret"],
    maxDetails: values["max-details"],
    maxHttp: values["max-http"],
    maxMinutes: values["max-minutes"],
    discoveryPages: values["discovery-pages"],
    importOnly: values["import-only"],
    noPublish: values["no-publish"],
    skipRestore: values["skip-restore"],
  };
}

function execGcloud(args) {
  const command = process.platform === "win32" ? "cmd.exe" : "gcloud";
  const commandArgs = process.platform === "win32" ? ["/d", "/c", "gcloud", ...args] : args;
  const output = execFileSync(command, commandArgs, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  return output.trim();
}

function mintIdentityToken(account) {
  const args = ["auth", "print-identity-token"];
  if (account) args.push("--account", account);
  const token = execGcloud(args);
  if (!token) throw new Error("Failed to mint Cloud Run identity token.");
  return token;
}

function resolveSyncToken(project, secretName, account, env = process.env) {
  if (env.SYNC_TOKEN?.trim()) return env.SYNC_TOKEN.trim();
  const args = ["secrets", "versions", "access", "latest", `--secret=${secretName}`, `--project=${project}`];
  if (account) args.push("--account", account);
  const token = execGcloud(args);
  if (!token) throw new Error("Failed to load staging sync token.");
  return token;
}

function runNode(scriptArgs, extraEnv = {}) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, scriptArgs, {
      cwd: root,
      stdio: "inherit",
      env: { ...process.env, ...extraEnv },
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolvePromise();
      else reject(new Error(`Step exited with code ${code}: node ${scriptArgs.join(" ")}`));
    });
  });
}

async function main() {
  const opts = parseLocalBubiletArgs();
  const stateDir = resolve(root, "state");
  const outputDir = resolve(root, "output/bubilet");
  await mkdir(stateDir, { recursive: true });
  await mkdir(outputDir, { recursive: true });
  const snapshotPath = resolve(stateDir, "bubilet-events.json");
  const coveragePath = resolve(stateDir, "bubilet-coverage.json");
  const reportPath = resolve(outputDir, "report.json");
  const receiptPath = resolve(outputDir, "publication.json");

  let syncToken = "";
  if (!opts.noPublish || !opts.skipRestore) {
    syncToken = resolveSyncToken(opts.project, opts.syncSecret, opts.account);
  }

  if (!opts.skipRestore) {
    const idToken = mintIdentityToken(opts.account);
    await runNode(
      ["checkpoint.mjs", "--output", snapshotPath, "--fallback", resolve(root, "../web/data/events.json")],
      {
        BIPLAN_URL: opts.origin,
        SYNC_TOKEN: syncToken,
        SERVERLESS_ID_TOKEN: idToken,
      },
    );
  }

  await runNode([
    "--experimental-strip-types",
    "run.mjs",
    "--sources",
    "bubilet",
    "--max-details",
    opts.maxDetails,
    "--max-http",
    opts.maxHttp,
    "--max-minutes",
    opts.maxMinutes,
    "--discovery-pages",
    opts.discoveryPages,
    "--raw-max-bytes",
    "3221225472",
    "--coverage",
    coveragePath,
    "--output",
    outputDir,
    "--snapshot",
    snapshotPath,
  ]);

  if (opts.noPublish) return;

  // Refresh the Cloud Run ID token after crawling because tokens expire after 60 minutes.
  const publishIdToken = mintIdentityToken(opts.account);
  const publishArgs = [
    "publish.mjs",
    "--report",
    reportPath,
    "--receipt",
    receiptPath,
    "--snapshot",
    snapshotPath,
  ];
  if (!opts.importOnly) publishArgs.push("--checkpoint");

  await runNode(publishArgs, {
    BIPLAN_URL: opts.origin,
    SYNC_TOKEN: syncToken,
    SERVERLESS_ID_TOKEN: publishIdToken,
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
