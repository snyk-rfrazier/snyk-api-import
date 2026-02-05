#!/usr/bin/env node
/**
 * Sync all organizations in a Snyk group with rate limiting.
 *
 * Lists all orgs in the group via the Snyk API, then runs the same sync logic
 * as `snyk-api-import sync --orgPublicId=<id>` for each org, with configurable
 * concurrency and delay to avoid overloading SCM and Snyk APIs.
 *
 * Usage (after npm run build):
 *   node dist/scripts/sync-all-orgs-in-group.js --groupId=<id> --source=github [options]
 *
 * Or: npm run sync:group -- --groupId=<id> --source=github [options]
 *
 * Options (same as sync where applicable):
 *   --groupId              Snyk group public id (required)
 *   --source                github | github-enterprise | github-cloud-app | bitbucket-cloud | bitbucket-cloud-app (required)
 *   --sourceUrl             Custom source URL (e.g. GitHub Enterprise)
 *   --dryRun                true | false (default: false)
 *   --snykProduct           Comma-separated: open-source, container, iac (default: open-source)
 *   --exclusionGlobs        Comma-separated globs to exclude
 *   --concurrency           Max orgs to sync at once (default: 1)
 *   --delayBetweenOrgsMs    Ms to wait after each org before starting the next (default: 5000)
 */

import pMap from 'p-map';
import sleep from 'sleep-promise';
import { requestsManager } from 'snyk-request-manager';
import { getAllOrgs } from '../lib/api/group';
import { syncOrg } from '../cmds/sync';
import type { SnykProductEntitlement } from '../lib/supported-project-types/supported-manifests';
import type { Org } from '../lib/types';
import {
  productEntitlements,
  SupportedIntegrationTypesUpdateProject,
  SupportedProductsUpdateProject,
} from '../lib/types';

const DEFAULT_CONCURRENCY = 1;
const DEFAULT_DELAY_BETWEEN_ORGS_MS = 5000;

function parseArgv(): {
  groupId: string;
  source: SupportedIntegrationTypesUpdateProject;
  sourceUrl?: string;
  dryRun: boolean;
  snykProduct: SupportedProductsUpdateProject[];
  exclusionGlobs: string[];
  concurrency: number;
  delayBetweenOrgsMs: number;
} {
  const args = process.argv.slice(2);
  const getVal = (key: string): string | undefined => {
    const prefix = `--${key}=`;
    const eq = args.find((a: string) => a.startsWith(prefix));
    if (eq) return eq.slice(prefix.length);
    const i = args.indexOf(`--${key}`);
    if (i >= 0 && args[i + 1] && !args[i + 1].startsWith('--'))
      return args[i + 1];
    return undefined;
  };
  const groupId = getVal('groupId');
  const source = getVal('source') as SupportedIntegrationTypesUpdateProject | undefined;
  if (!groupId || !source) {
    console.error(
      'Usage: node dist/scripts/sync-all-orgs-in-group.js --groupId=<id> --source=github [--sourceUrl=...] [--dryRun=true] [--snykProduct=open-source,iac] [--exclusionGlobs=...] [--concurrency=1] [--delayBetweenOrgsMs=5000]',
    );
    process.exitCode = 1;
    process.exit(1);
  }
  const dryRunRaw = getVal('dryRun') ?? getVal('dry-run') ?? 'false';
  const dryRun =
    dryRunRaw === 'true' ||
    dryRunRaw === '1' ||
    dryRunRaw === 'yes';

  const snykProductRaw = getVal('snykProduct') ?? 'open-source';
  const snykProduct = snykProductRaw
    .split(',')
    .map((s) => s.trim() as SupportedProductsUpdateProject)
    .filter((s) => Object.values(SupportedProductsUpdateProject).includes(s));
  if (snykProduct.length === 0) snykProduct.push(SupportedProductsUpdateProject.OPEN_SOURCE);

  const exclusionGlobsRaw = getVal('exclusionGlobs');
  const exclusionGlobs = exclusionGlobsRaw
    ? exclusionGlobsRaw.split(',').map((s) => s.trim()).filter(Boolean)
    : [];

  const concurrency = Math.max(
    1,
    parseInt(getVal('concurrency') ?? String(DEFAULT_CONCURRENCY), 10) || DEFAULT_CONCURRENCY,
  );
  const delayBetweenOrgsMs =
    parseInt(getVal('delayBetweenOrgsMs') ?? String(DEFAULT_DELAY_BETWEEN_ORGS_MS), 10) ||
    DEFAULT_DELAY_BETWEEN_ORGS_MS;

  const validSources = Object.values(SupportedIntegrationTypesUpdateProject);
  if (!validSources.includes(source)) {
    console.error(
      `Invalid --source. Must be one of: ${validSources.join(', ')}`,
    );
    process.exitCode = 1;
    process.exit(1);
  }

  return {
    groupId: groupId as string,
    source: source as SupportedIntegrationTypesUpdateProject,
    sourceUrl: getVal('sourceUrl'),
    dryRun,
    snykProduct,
    exclusionGlobs,
    concurrency,
    delayBetweenOrgsMs,
  };
}

async function main(): Promise<void> {
  const opts = parseArgv();

  console.log(
    `Syncing all orgs in group ${opts.groupId} (source=${opts.source}, concurrency=${opts.concurrency}, delayBetweenOrgsMs=${opts.delayBetweenOrgsMs}, dryRun=${opts.dryRun})`,
  );

  const requestManager = new requestsManager({
    userAgentPrefix: 'snyk-api-import:sync-group',
    period: 1000,
    maxRetryCount: 3,
  });

  const orgs = await getAllOrgs(requestManager, opts.groupId);
  console.log(`Found ${orgs.length} organization(s) in group.`);

  if (orgs.length === 0) {
    console.log('Nothing to sync.');
    return;
  }

  const entitlements: SnykProductEntitlement[] = opts.snykProduct.map(
    (p) => productEntitlements[p as SupportedProductsUpdateProject],
  );
  const config = {
    dryRun: opts.dryRun,
    entitlements,
    manifestTypes: [] as string[],
    exclusionGlobs: opts.exclusionGlobs,
  };
  const sourceList = [opts.source];

  const results: { orgId: string; orgName: string; exitCode: number }[] = [];

  await pMap(
    orgs,
    async (org: Org) => {
      const orgId = org.id;
      const orgName = org.name ?? orgId;
      try {
        if (opts.delayBetweenOrgsMs > 0) {
          await sleep(opts.delayBetweenOrgsMs);
        }
        const res = await syncOrg(
          sourceList,
          orgId,
          opts.sourceUrl,
          config,
        );
        results.push({ orgId, orgName, exitCode: res.exitCode });
        if (res.exitCode === 0) {
          console.log(`[OK] ${orgName} (${orgId})`);
        } else {
          console.error(`[FAIL] ${orgName} (${orgId}): ${res.message}`);
        }
        return res;
      } catch (e: any) {
        console.error(`[ERROR] ${orgName} (${orgId}): ${e?.message ?? e}`);
        results.push({ orgId, orgName, exitCode: 1 });
        // Don't throw: continue syncing remaining orgs
      }
    },
    { concurrency: opts.concurrency },
  );

  const failed = results.filter((r) => r.exitCode !== 0);
  const passed = results.filter((r) => r.exitCode === 0);
  console.log(
    `\nDone. Passed: ${passed.length}, Failed: ${failed.length} of ${results.length} orgs.`,
  );
  if (failed.length > 0) {
    process.exitCode = 1;
  }
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
