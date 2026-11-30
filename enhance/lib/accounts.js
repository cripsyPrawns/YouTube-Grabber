import { createHmac, randomBytes, randomUUID, scryptSync, timingSafeEqual } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { ACCOUNTS_FILE, DATA_DIR, SECRET_FILE } from './tools.js';

/**
 * Subscription plans. What differs between them is what the renderer can
 * actually do, not an artificial lock: resolution, the motion interpolator,
 * and how many minutes of video you may process a month.
 */
export const PLANS = {
  free: {
    id: 'free',
    name: 'Free',
    price: 0,
    maxUpscale: 2,
    maxHeight: 1080,
    monthlyMinutes: 5,
    interpolators: ['blend', 'dup'],
    blurb: 'Try it on a short clip: 2x upscale, smooth 60 fps, 5 minutes a month.',
  },
  pro: {
    id: 'pro',
    name: 'Pro',
    price: 19,
    maxUpscale: 4,
    maxHeight: 2160,
    monthlyMinutes: 120,
    interpolators: ['mci', 'blend', 'dup'],
    blurb: '4x upscale to 4K, motion-compensated 60/120 fps, 2 hours a month.',
  },
  studio: {
    id: 'studio',
    name: 'Studio',
    price: 49,
    maxUpscale: 4,
    maxHeight: 2160,
    monthlyMinutes: 600,
    interpolators: ['mci', 'blend', 'dup'],
    blurb: 'Everything in Pro, 10 hours a month, priority in the render queue.',
  },
};

const PLAN_IDS = Object.keys(PLANS);

export const planOf = (user) => PLANS[user?.plan] || PLANS.free;

const monthKey = (date = new Date()) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;

function hashPassword(password, salt) {
  return scryptSync(String(password), salt, 64).toString('hex');
}

function safeEqual(a, b) {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  return left.length === right.length && timingSafeEqual(left, right);
}

/**
 * Accounts, sessions, quotas and licence keys, all in one JSON file.
 *
 * Demo accounts are lazily created so the app is usable the second it starts;
 * a real deployment would drop `DEMO_ACCOUNT` and point sign-up at Stripe.
 */
export class Accounts {
  #users = [];
  #sessions = new Map();
  #secret = '';
  #dir = DATA_DIR;
  #accountsFile = ACCOUNTS_FILE;
  #secretFile = SECRET_FILE;

  static async open({ dataDir = DATA_DIR, demo = true } = {}) {
    const accounts = new Accounts();
    accounts.#dir = dataDir;
    accounts.#accountsFile = path.join(dataDir, 'accounts.json');
    accounts.#secretFile = path.join(dataDir, 'secret');
    await mkdir(dataDir, { recursive: true });
    accounts.#secret = await accounts.#loadSecret();
    await accounts.#load();
    if (demo) await accounts.#ensureDemo();
    return accounts;
  }

  async #loadSecret() {
    try {
      const existing = (await readFile(this.#secretFile, 'utf8')).trim();
      if (existing.length >= 32) return existing;
    } catch {
      /* first run */
    }
    const fresh = randomBytes(32).toString('hex');
    await writeFile(this.#secretFile, `${fresh}\n`, { mode: 0o600 });
    return fresh;
  }

  async #load() {
    try {
      const raw = JSON.parse(await readFile(this.#accountsFile, 'utf8'));
      this.#users = Array.isArray(raw.users) ? raw.users : [];
      for (const [token, session] of Object.entries(raw.sessions || {})) {
        if (session?.userId) this.#sessions.set(token, session);
      }
    } catch {
      this.#users = [];
    }
  }

  async #save() {
    const payload = {
      users: this.#users,
      sessions: Object.fromEntries(this.#sessions),
    };
    const temp = path.join(this.#dir, `.accounts.${process.pid}.tmp`);
    await writeFile(temp, `${JSON.stringify(payload, null, 2)}\n`);
    await rename(temp, this.#accountsFile);
  }

  async #ensureDemo() {
    if (this.#users.some((user) => user.email === 'demo@enhance.local')) return;
    const salt = randomBytes(16).toString('hex');
    this.#users.push({
      id: randomUUID(),
      email: 'demo@enhance.local',
      salt,
      hash: hashPassword('demo1234', salt),
      plan: 'studio',
      planRenewsAt: Date.now() + 30 * 86_400_000,
      usage: { month: monthKey(), minutes: 0 },
      createdAt: Date.now(),
      demo: true,
    });
    await this.#save();
  }

  // ---------- sessions ----------

  #session(token) {
    const session = this.#sessions.get(token);
    if (!session) return null;
    if (Date.now() - session.createdAt > 30 * 86_400_000) {
      this.#sessions.delete(token);
      return null;
    }
    return session;
  }

  userForToken(token) {
    if (!token) return null;
    const session = this.#session(token);
    if (!session) return null;
    return this.#users.find((user) => user.id === session.userId) || null;
  }

  userById(id) {
    return this.#users.find((user) => user.id === id) || null;
  }

  userByEmail(email) {
    const address = String(email || '').trim().toLowerCase();
    return this.#users.find((user) => user.email === address) || null;
  }

  async #startSession(user) {
    const token = randomBytes(24).toString('hex');
    this.#sessions.set(token, { userId: user.id, createdAt: Date.now() });
    await this.#save();
    return token;
  }

  async signup(email, password) {
    const address = String(email || '').trim().toLowerCase();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(address)) throw new Error('That email does not look right');
    if (String(password || '').length < 6) throw new Error('Use a password of at least 6 characters');
    if (this.#users.some((user) => user.email === address)) throw new Error('That email already has an account');

    const salt = randomBytes(16).toString('hex');
    const user = {
      id: randomUUID(),
      email: address,
      salt,
      hash: hashPassword(password, salt),
      plan: 'free',
      planRenewsAt: 0,
      usage: { month: monthKey(), minutes: 0 },
      createdAt: Date.now(),
      demo: false,
    };
    this.#users.push(user);
    const token = await this.#startSession(user);
    return { token, user };
  }

  async login(email, password) {
    const address = String(email || '').trim().toLowerCase();
    const user = this.#users.find((entry) => entry.email === address);
    // Same message either way: never reveal which addresses exist.
    if (!user || !safeEqual(hashPassword(password, user.salt), user.hash)) {
      throw new Error('Wrong email or password');
    }
    const token = await this.#startSession(user);
    return { token, user };
  }

  async logout(token) {
    if (this.#sessions.delete(token)) await this.#save();
  }

  // ---------- usage ----------

  #rollUsage(user) {
    const key = monthKey();
    if (!user.usage || user.usage.month !== key) user.usage = { month: key, minutes: 0 };
    return user.usage;
  }

  /** Minutes left this month. `Infinity` is reported as a large number. */
  remainingMinutes(user) {
    const plan = planOf(user);
    const usage = this.#rollUsage(user);
    return Math.max(0, plan.monthlyMinutes - usage.minutes);
  }

  async charge(user, minutes) {
    const plan = planOf(user);
    const usage = this.#rollUsage(user);
    if (usage.minutes + minutes > plan.monthlyMinutes + 1e-6) {
      throw new Error(
        `That render needs ${minutes.toFixed(1)} min but the ${plan.name} plan has ${this.remainingMinutes(user).toFixed(1)} min left this month`,
      );
    }
    usage.minutes = Math.round((usage.minutes + minutes) * 10) / 10;
    await this.#save();
  }

  async refund(user, minutes) {
    const usage = this.#rollUsage(user);
    usage.minutes = Math.max(0, Math.round((usage.minutes - minutes) * 10) / 10);
    await this.#save();
  }

  // ---------- licences ----------

  /** `ENH-<PLAN>-<YYYYMMDD>-<sig>`. Only this server's secret can mint one. */
  mintLicense(planId, days) {
    const plan = PLAN_IDS.includes(planId) ? planId : 'pro';
    const expiry = new Date(Date.now() + Math.max(1, Number(days) || 30) * 86_400_000);
    const stamp = `${expiry.getFullYear()}${String(expiry.getMonth() + 1).padStart(2, '0')}${String(expiry.getDate()).padStart(2, '0')}`;
    const signature = createHmac('sha256', this.#secret).update(`${plan}.${stamp}`).digest('hex').slice(0, 16);
    return `ENH-${plan.toUpperCase()}-${stamp}-${signature}`;
  }

  readLicense(key) {
    const match = /^ENH-([A-Z]+)-(\d{8})-([a-f0-9]{16})$/i.exec(String(key || '').trim());
    if (!match) throw new Error('That does not look like a licence key');
    const plan = match[1].toLowerCase();
    if (!PLAN_IDS.includes(plan) || plan === 'free') throw new Error('Unknown plan on that key');
    const stamp = match[2];
    const expected = createHmac('sha256', this.#secret).update(`${plan}.${stamp}`).digest('hex').slice(0, 16);
    if (!safeEqual(expected, match[3].toLowerCase())) throw new Error('That licence key is not valid');
    const expires = new Date(
      Number(stamp.slice(0, 4)),
      Number(stamp.slice(4, 6)) - 1,
      Number(stamp.slice(6, 8)),
      23, 59, 59,
    );
    if (Number.isNaN(expires.getTime())) throw new Error('That licence key has a bad expiry date');
    return { plan, expiresAt: expires.getTime(), expired: expires.getTime() < Date.now() };
  }

  async activate(user, key) {
    const licence = this.readLicense(key);
    if (licence.expired) throw new Error('That licence key has expired');
    user.plan = licence.plan;
    user.planRenewsAt = licence.expiresAt;
    user.licenceKey = String(key).trim();
    await this.#save();
    return user;
  }

  /** Drop back to free once a paid period has run out. */
  async expireStale() {
    let changed = false;
    for (const user of this.#users) {
      if (user.plan !== 'free' && user.planRenewsAt && user.planRenewsAt < Date.now()) {
        user.plan = 'free';
        user.planRenewsAt = 0;
        changed = true;
      }
    }
    if (changed) await this.#save();
  }

  // ---------- views ----------

  publicUser(user) {
    if (!user) return null;
    const plan = planOf(user);
    this.#rollUsage(user);
    return {
      id: user.id,
      email: user.email,
      plan: plan.id,
      planName: plan.name,
      planPrice: plan.price,
      maxUpscale: plan.maxUpscale,
      maxHeight: plan.maxHeight,
      interpolators: plan.interpolators,
      monthlyMinutes: plan.monthlyMinutes,
      minutesUsed: user.usage.minutes,
      minutesLeft: Math.round(this.remainingMinutes(user) * 10) / 10,
      planRenewsAt: user.planRenewsAt || 0,
      demo: Boolean(user.demo),
    };
  }
}
