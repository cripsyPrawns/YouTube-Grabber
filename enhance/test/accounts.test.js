import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Accounts, planOf } from '../lib/accounts.js';

async function freshAccounts() {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'lumen-enhance-'));
  const accounts = await Accounts.open({ dataDir: dir, demo: false });
  return { dir, accounts };
}

test('sign up, sign in, and a session that survives a restart', async () => {
  const { dir, accounts } = await freshAccounts();
  try {
    const { token, user } = await accounts.signup('Person@Example.com', 'hunter22');
    assert.equal(user.plan, 'free');
    assert.equal(accounts.publicUser(user).email, 'person@example.com');

    const reopened = await Accounts.open({ dataDir: dir, demo: false });
    assert.equal(reopened.userForToken(token)?.email, 'person@example.com');

    await assert.rejects(() => reopened.signup('person@example.com', 'another1'), /already has an account/);
    await assert.rejects(() => reopened.login('person@example.com', 'wrong'), /Wrong email or password/);
    await assert.rejects(() => reopened.login('nobody@example.com', 'x'), /Wrong email or password/);

    const session = await reopened.login('person@example.com', 'hunter22');
    assert.equal(reopened.userForToken(session.token)?.id, user.id);

    await reopened.logout(session.token);
    assert.equal(reopened.userForToken(session.token), null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('short passwords and bad emails are refused', async () => {
  const { dir, accounts } = await freshAccounts();
  try {
    await assert.rejects(() => accounts.signup('not-an-email', 'hunter22'), /does not look right/);
    await assert.rejects(() => accounts.signup('a@b.co', 'short'), /at least 6 characters/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('the free plan has five minutes and then it is done', async () => {
  const { dir, accounts } = await freshAccounts();
  try {
    const { user } = await accounts.signup('a@b.co', 'hunter22');
    assert.equal(planOf(user).monthlyMinutes, 5);
    await accounts.charge(user, 4);
    assert.equal(accounts.remainingMinutes(user), 1);
    await assert.rejects(() => accounts.charge(user, 3), /Free plan has 1\.0 min left/);
    await accounts.refund(user, 2);
    assert.equal(accounts.remainingMinutes(user), 3);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a minted licence upgrades the plan and a tampered one is refused', async () => {
  const { dir, accounts } = await freshAccounts();
  try {
    const { user } = await accounts.signup('a@b.co', 'hunter22');
    const key = accounts.mintLicense('pro', 30);
    assert.match(key, /^ENH-PRO-\d{8}-[a-f0-9]{16}$/);

    await accounts.activate(user, key);
    assert.equal(user.plan, 'pro');
    assert.equal(planOf(user).maxUpscale, 4);
    assert.ok(user.planRenewsAt > Date.now());

    const tampered = key.replace(/.$/, (c) => (c === 'a' ? 'b' : 'a'));
    await assert.rejects(() => accounts.activate(user, tampered), /not valid/);
    await assert.rejects(() => accounts.activate(user, 'hello'), /does not look like a licence key/);
    await assert.rejects(() => accounts.activate(user, accounts.mintLicense('free', 30)), /Unknown plan/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a licence from another installation does not work here', async () => {
  const mine = await freshAccounts();
  const theirs = await freshAccounts();
  try {
    const { user } = await mine.accounts.signup('a@b.co', 'hunter22');
    const foreign = theirs.accounts.mintLicense('studio', 30);
    await assert.rejects(() => mine.accounts.activate(user, foreign), /not valid/);
  } finally {
    await rm(mine.dir, { recursive: true, force: true });
    await rm(theirs.dir, { recursive: true, force: true });
  }
});

test('an expired subscription drops back to free', async () => {
  const { dir, accounts } = await freshAccounts();
  try {
    const { user } = await accounts.signup('a@b.co', 'hunter22');
    user.plan = 'pro';
    user.planRenewsAt = Date.now() - 1000;
    await accounts.expireStale();
    assert.equal(user.plan, 'free');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('the demo account is created on demand and is a studio plan', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'lumen-enhance-'));
  try {
    const accounts = await Accounts.open({ dataDir: dir });
    const { user } = await accounts.login('demo@enhance.local', 'demo1234');
    assert.equal(user.plan, 'studio');
    assert.equal(planOf(user).monthlyMinutes, 600);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
