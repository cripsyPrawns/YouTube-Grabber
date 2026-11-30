#!/usr/bin/env node
/**
 * Mint a subscription licence key by hand.
 *
 *   node enhance/mint.js --plan pro --days 30
 *
 * The same key can be minted by the running server at POST /api/admin/licence
 * when ENHANCE_ADMIN_KEY is set. Both sign with the secret in enhance/data/, so
 * keys only work against the installation that made them.
 */
import { Accounts } from './lib/accounts.js';

const argv = process.argv.slice(2);
const flag = (name, fallback) => {
  const index = argv.indexOf(name);
  return index >= 0 && argv[index + 1] ? argv[index + 1] : fallback;
};

const plan = flag('--plan', 'pro');
const days = Number(flag('--days', 30));

if (!['pro', 'studio'].includes(plan)) {
  process.stderr.write('  Plan must be pro or studio.\n');
  process.exit(1);
}

const accounts = await Accounts.open({ demo: false });
const key = accounts.mintLicense(plan, Number.isFinite(days) ? days : 30);
const licence = accounts.readLicense(key);

process.stdout.write(
  `\n  ${key}\n\n` +
    `  ${licence.plan} · valid until ${new Date(licence.expiresAt).toLocaleString()}\n` +
    `  Redeem it in the app under Account → Licence key.\n\n`,
);
