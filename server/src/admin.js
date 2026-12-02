// NEXORA Admin Hub API: POST /api/admin/<action>.
//
// Sign-in has three steps, each checked here on the server:
//   auth-school  { school_code }               → a five-minute challenge
//   auth-login   { challenge, login_code }     → the challenge now knows the account
//   auth-secret  { challenge, secret_code }    → an admin session token
// Codes are stored only as bcrypt hashes (nexora_admin.settings / accounts).
// A challenge allows three wrong answers; an account locks after repeated wrong
// secret codes; every address is rate limited; every outcome is written to
// nexora_admin.security_events.
//
// The session token is opaque (not a JWT), stored as a SHA-256 hash, and has an
// absolute lifetime and an idle timeout. It cannot be used anywhere else in the
// API. Sensitive actions also need the secret code re-entered within the last
// few minutes ("step-up"). Every change is written to nexora_admin.audit_log.
//
// All SQL here runs with the server's own privileges, after the checks.
import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import { ApiError } from './errors.js';
import { createAdminActions } from './admin-actions.js';

export const ADMIN_PERMISSIONS = ['students', 'teachers', 'parents', 'attendance', 'content', 'notifications', 'reports', 'settings', 'security'];
export const MAX_FILE_BYTES = 5 * 1024 * 1024;
const CHALLENGE_MINUTES = 5;
const CHALLENGE_TRIES = 3;
const BCRYPT_COST = 12;
// Compared against when nothing matches, at the same cost as real codes, so a
// wrong answer takes as long as a right one.
const DUMMY_HASH = bcrypt.hashSync('nexora-admin-no-match', BCRYPT_COST);

const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');
const randomToken = () => crypto.randomBytes(32).toString('base64url');
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
// Random code in groups, e.g. ADM-7KQ2-M9XD. No 0/O or 1/I to misread.
export function generateCode(prefix, groups = 2, size = 4) {
  const parts = [];
  for (let g = 0; g < groups; g++) {
    let part = '';
    for (let i = 0; i < size; i++) part += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)];
    parts.push(part);
  }
  return [prefix, ...parts].filter(Boolean).join('-');
}
export const hashCode = code => bcrypt.hash(String(code), BCRYPT_COST);
const normaliseCode = value => (typeof value === 'string' ? value.trim().toUpperCase() : '');

// ------------------------------------------------------------------ input helpers
const text = (value, max, { required = false, label = 'Value' } = {}) => {
  const v = typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : value == null ? '' : String(value).trim();
  if (required && !v) throw new ApiError(400, 'invalid_input', `${label} is required.`);
  if (v.length > max) throw new ApiError(400, 'invalid_input', `${label} must be at most ${max} characters.`);
  return v || null;
};
const longText = (value, max, label) => {
  const v = typeof value === 'string' ? value.replace(/\r\n/g, '\n').trim() : '';
  if (v.length > max) throw new ApiError(400, 'invalid_input', `${label} must be at most ${max} characters.`);
  return v || null;
};
const email = (value, label = 'E-mail') => {
  const v = text(value, 200, { label });
  if (v && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)) throw new ApiError(400, 'invalid_input', `${label} is not a valid address.`);
  return v ? v.toLowerCase() : null;
};
const phone = (value, label = 'Phone') => {
  const v = text(value, 40, { label });
  if (v && !/^[+0-9 ()-]{5,40}$/.test(v)) throw new ApiError(400, 'invalid_input', `${label} may contain digits, spaces, +, - and brackets only.`);
  return v;
};
const id = (value, label = 'Record') => {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n <= 0) throw new ApiError(400, 'invalid_input', `${label} is not valid.`);
  return n;
};
const uuid = (value, label = 'Record') => {
  if (typeof value !== 'string' || !/^[0-9a-f-]{36}$/i.test(value)) throw new ApiError(400, 'invalid_input', `${label} is not valid.`);
  return value;
};
const date = (value, label = 'Date', { required = false } = {}) => {
  if (!value && !required) return null;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(Date.parse(value + 'T00:00:00Z'))) {
    throw new ApiError(400, 'invalid_input', `${label} must be a date (YYYY-MM-DD).`);
  }
  return value;
};
const list = (value, max, itemMax, label) => {
  const items = Array.isArray(value) ? value : typeof value === 'string' ? value.split(',') : [];
  const cleaned = [...new Set(items.map(item => String(item).trim().replace(/\s+/g, ' ')).filter(Boolean))];
  if (cleaned.length > max) throw new ApiError(400, 'invalid_input', `At most ${max} ${label}.`);
  if (cleaned.some(item => item.length > itemMax)) throw new ApiError(400, 'invalid_input', `Each of the ${label} must be at most ${itemMax} characters.`);
  return cleaned;
};
const audience = value => {
  const items = list(value, 3, 10, 'audiences').map(item => item.toLowerCase());
  if (!items.length || items.some(item => !['students', 'teachers', 'parents'].includes(item))) {
    throw new ApiError(400, 'invalid_input', 'Choose who should see this: students, teachers and/or parents.');
  }
  return items;
};
const cardUid = value => {
  const raw = typeof value === 'string' ? value.trim() : '';
  const uid = raw.replace(/[^a-fA-F0-9]/g, '').toUpperCase();
  if (raw && !/^[0-9A-F]{8,20}$/.test(uid)) throw new ApiError(400, 'invalid_input', 'A card UID is 8 to 20 hex characters, for example 39C38E02.');
  return uid || null;
};
const validPassword = password => typeof password === 'string' && password.length >= 10 && password.length <= 72;
const STUDENT_CODE = /^[A-Z0-9-]{4,40}$/;

export function createAdminApi({ db, config, log = console, push = null, clientIp, saveStudentAccount, limiter }) {
  // Per address, across all three steps. In memory, like the other limits.
  const signInLimiter = limiter(15);
  const run = work => db.run(null, work);
  const one = async (query, sql, params) => (await query(sql, params)).rows[0] ?? null;
  const rows = async (query, sql, params) => (await query(sql, params)).rows;

  async function settings(query, key) {
    return (await one(query, 'select value from nexora_admin.settings where key = $1', [key]))?.value ?? {};
  }
  async function security(query) {
    const s = await settings(query, 'security');
    const bound = (value, min, max, fallback) => (Number.isFinite(Number(value)) ? Math.min(max, Math.max(min, Number(value))) : fallback);
    return {
      idleMinutes: bound(s.session_idle_minutes, 5, 240, 30),
      maxHours: bound(s.session_max_hours, 1, 24, 8),
      lockoutThreshold: bound(s.lockout_threshold, 3, 20, 5),
      lockoutMinutes: bound(s.lockout_minutes, 5, 1440, 30),
      stepUpMinutes: bound(s.step_up_minutes, 1, 30, 5),
    };
  }

  const userAgent = req => String(req.headers['user-agent'] || '').slice(0, 300) || null;
  async function securityEvent(query, req, kind, accountId = null, detail = null) {
    await query('insert into nexora_admin.security_events (kind, account_id, ip, user_agent, detail) values ($1, $2, $3, $4, $5)',
      [kind, accountId, clientIp(req), userAgent(req), detail]);
  }
  async function audit(query, ctx, action, targetType, targetId, summary, details = null) {
    await query(
      `insert into nexora_admin.audit_log (account_id, actor_name, action, target_type, target_id, summary, details, ip)
       values ($1, $2, $3, $4, $5, $6, $7::text::jsonb, $8)`,
      [ctx.account.id, ctx.account.display_name, action, targetType, targetId == null ? null : String(targetId), summary,
        details == null ? null : JSON.stringify(details), clientIp(ctx.req)]);
  }

  const publicAccount = account => ({
    id: account.id,
    display_name: account.display_name,
    is_primary: account.is_primary,
    permissions: account.is_primary ? ADMIN_PERMISSIONS : account.permissions,
  });

  // ---------------------------------------------------------------- sign-in
  const refuse = () => new ApiError(401, 'invalid_code', 'That code is not correct.');
  function guardAddress(req) {
    const ip = clientIp(req);
    if (signInLimiter.blocked(ip)) throw new ApiError(429, 'too_many_attempts', 'Too many attempts from this network. Please wait 15 minutes and try again.');
    return ip;
  }

  async function loadChallenge(query, token, stage) {
    if (typeof token !== 'string' || token.length < 20 || token.length > 100) throw new ApiError(401, 'challenge_expired', 'Your sign-in has expired. Start again with the school code.');
    const challenge = await one(query,
      `select id, stage, account_id, attempts from nexora_admin.challenges
       where token_hash = $1 and expires_at > now() for update`, [sha256(token)]);
    if (!challenge || challenge.stage !== stage) throw new ApiError(401, 'challenge_expired', 'Your sign-in has expired. Start again with the school code.');
    return challenge;
  }
  // A wrong answer uses up one of the challenge's tries; the last one ends it.
  async function spendTry(query, challenge) {
    if (challenge.attempts + 1 >= CHALLENGE_TRIES) {
      await query('delete from nexora_admin.challenges where id = $1', [challenge.id]);
      return true;
    }
    await query('update nexora_admin.challenges set attempts = attempts + 1 where id = $1', [challenge.id]);
    return false;
  }

  async function authSchool(req, body) {
    const ip = guardAddress(req);
    const code = typeof body.school_code === 'string' ? body.school_code.trim() : '';
    const stored = await run(query => settings(query, 'school_code'));
    if (!stored.hash) {
      log.error('Admin Hub: no school code is set. Run: cd server && npm run admin:setup');
      throw new ApiError(503, 'not_configured', 'The Admin Hub has not been set up yet. Ask the system administrator to run the admin setup.');
    }
    const ok = code.length >= 4 && code.length <= 100 && await bcrypt.compare(code.toUpperCase(), stored.hash);
    if (!ok) {
      signInLimiter.hit(ip);
      await run(query => securityEvent(query, req, 'failed_school_code'));
      throw refuse();
    }
    const token = randomToken();
    await run(async query => {
      await query('delete from nexora_admin.challenges where expires_at <= now()');
      await query(
        `insert into nexora_admin.challenges (token_hash, stage, ip, expires_at)
         values ($1, 1, $2, now() + interval '${CHALLENGE_MINUTES} minutes')`, [sha256(token), ip]);
    });
    return { challenge: token, expires_in: CHALLENGE_MINUTES * 60 };
  }

  async function authLogin(req, body) {
    const ip = guardAddress(req);
    const code = normaliseCode(body.login_code);
    // Refusals are returned, not thrown, so the transaction commits the spent
    // try and the security event before the error is sent.
    const outcome = await run(async query => {
      const challenge = await loadChallenge(query, body.challenge, 1);
      // Few administrators, so compare against each active one. Wrong codes take
      // as long as right ones.
      const accounts = await rows(query, 'select id, login_code_hash from nexora_admin.accounts where active order by created_at');
      let match = null;
      for (const account of accounts) {
        if (code && code.length <= 60 && await bcrypt.compare(code, account.login_code_hash)) { match = account; break; }
      }
      if (!accounts.length) await bcrypt.compare(code || 'x', DUMMY_HASH);
      if (!match) {
        signInLimiter.hit(ip);
        const ended = await spendTry(query, challenge);
        await securityEvent(query, req, 'failed_login_code', null, ended ? 'challenge ended' : null);
        return { error: ended ? new ApiError(401, 'challenge_expired', 'Too many wrong codes. Start again with the school code.') : refuse() };
      }
      await query('update nexora_admin.challenges set stage = 2, account_id = $2, attempts = 0 where id = $1', [challenge.id, match.id]);
      return { result: { challenge: body.challenge, stage: 2 } };
    });
    if (outcome.error) throw outcome.error;
    return outcome.result;
  }

  async function authSecret(req, body) {
    const ip = guardAddress(req);
    const code = typeof body.secret_code === 'string' ? body.secret_code.trim() : '';
    // Checked in one transaction, then the outcome is written in its own, so a
    // refusal still records the failure and the lock.
    const outcome = await run(async query => {
      const challenge = await loadChallenge(query, body.challenge, 2);
      const account = await one(query,
        `select id, display_name, secret_code_hash, active, failed_attempts, locked_until > now() as locked, is_primary, permissions
         from nexora_admin.accounts where id = $1 for update`, [challenge.account_id]);
      const limits = await security(query);
      if (!account || !account.active || account.locked) {
        await bcrypt.compare(code || 'x', DUMMY_HASH);
        await query('delete from nexora_admin.challenges where id = $1', [challenge.id]);
        await securityEvent(query, req, account?.locked ? 'locked_sign_in' : 'inactive_sign_in', account?.id ?? null);
        return { error: account?.locked
          ? new ApiError(423, 'account_locked', 'This administrator account is locked after too many wrong codes. Try again later or ask the primary administrator.')
          : refuse() };
      }
      const ok = code.length >= 8 && code.length <= 100 && await bcrypt.compare(code, account.secret_code_hash);
      if (!ok) {
        signInLimiter.hit(ip);
        const failures = account.failed_attempts + 1;
        if (failures >= limits.lockoutThreshold) {
          await query(`update nexora_admin.accounts set failed_attempts = 0, locked_until = now() + make_interval(mins => $2) where id = $1`,
            [account.id, limits.lockoutMinutes]);
          await query('delete from nexora_admin.challenges where id = $1', [challenge.id]);
          await securityEvent(query, req, 'account_locked', account.id, `${failures} wrong secret codes`);
          return { error: new ApiError(423, 'account_locked', `Too many wrong secret codes. This account is locked for ${limits.lockoutMinutes} minutes.`) };
        }
        await query('update nexora_admin.accounts set failed_attempts = $2 where id = $1', [account.id, failures]);
        const ended = await spendTry(query, challenge);
        await securityEvent(query, req, 'failed_secret_code', account.id);
        return { error: ended ? new ApiError(401, 'challenge_expired', 'Too many wrong codes. Start again with the school code.') : refuse() };
      }

      const token = randomToken();
      await query('delete from nexora_admin.challenges where id = $1', [challenge.id]);
      await query('delete from nexora_admin.sessions where expires_at <= now() or last_seen_at < now() - interval \'1 day\'');
      const session = await one(query,
        `insert into nexora_admin.sessions (account_id, token_hash, ip, user_agent, expires_at, step_up_at)
         values ($1, $2, $3, $4, now() + make_interval(hours => $5), now())
         returning (extract(epoch from expires_at) * 1000)::bigint::text as expires_ms`,
        [account.id, sha256(token), ip, userAgent(req), limits.maxHours]);
      await query('update nexora_admin.accounts set failed_attempts = 0, locked_until = null, last_login_at = now() where id = $1', [account.id]);
      await securityEvent(query, req, 'sign_in', account.id);
      return {
        result: {
          token,
          expires_at: Number(session.expires_ms),
          idle_minutes: limits.idleMinutes,
          admin: publicAccount(account),
        },
      };
    });
    if (outcome.error) throw outcome.error;
    signInLimiter.clear(ip);
    return outcome.result;
  }

  // ---------------------------------------------------------------- sessions
  // The caller's session and account, or a 401. Touches last_seen_at.
  async function authenticate(req) {
    const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    if (!token || token.length > 100) throw new ApiError(401, 'admin_session_required', 'Please sign in to the Admin Hub.');
    const outcome = await run(async query => {
      const limits = await security(query);
      const found = await one(query,
        `select s.id as session_id, s.step_up_at > now() - make_interval(mins => $2) as stepped_up,
                s.last_seen_at > now() - make_interval(mins => $3) as fresh, s.expires_at > now() as live,
                a.id, a.display_name, a.is_primary, a.permissions, a.active, a.locked_until > now() as locked
         from nexora_admin.sessions s join nexora_admin.accounts a on a.id = s.account_id
         where s.token_hash = $1`, [sha256(token), limits.stepUpMinutes, limits.idleMinutes]);
      if (!found) return { error: new ApiError(401, 'admin_session_required', 'Please sign in to the Admin Hub.') };
      if (!found.live || !found.fresh || !found.active || found.locked) {
        // Committed before the refusal is sent.
        await query('delete from nexora_admin.sessions where id = $1', [found.session_id]);
        await securityEvent(query, req, 'session_expired', found.id, !found.live ? 'max age' : !found.fresh ? 'idle' : 'account disabled');
        return { error: new ApiError(401, 'admin_session_expired', 'Your Admin Hub session has ended. Please sign in again.') };
      }
      await query('update nexora_admin.sessions set last_seen_at = now() where id = $1', [found.session_id]);
      return {
        req,
        sessionId: found.session_id,
        steppedUp: found.stepped_up,
        account: { id: found.id, display_name: found.display_name, is_primary: found.is_primary, permissions: found.is_primary ? ADMIN_PERMISSIONS : found.permissions },
        limits,
      };
    });
    if (outcome.error) throw outcome.error;
    return outcome;
  }

  const can = (ctx, permission) => ctx.account.is_primary || ctx.account.permissions.includes(permission);
  function need(ctx, permission) {
    if (!can(ctx, permission)) throw new ApiError(403, 'forbidden', 'Your administrator account does not have access to this section.');
  }
  function needPrimary(ctx) {
    if (!ctx.account.is_primary) throw new ApiError(403, 'forbidden', 'Only the primary administrator can do this.');
  }
  function needStepUp(ctx) {
    if (!ctx.steppedUp) throw new ApiError(403, 'step_up_required', 'Enter your secret code again to confirm this action.');
  }

  async function stepUp(ctx, body) {
    const ip = guardAddress(ctx.req);
    const code = typeof body.secret_code === 'string' ? body.secret_code.trim() : '';
    return run(async query => {
      const account = await one(query, 'select secret_code_hash, failed_attempts from nexora_admin.accounts where id = $1 for update', [ctx.account.id]);
      const ok = code.length >= 8 && code.length <= 100 && await bcrypt.compare(code, account.secret_code_hash);
      if (!ok) {
        signInLimiter.hit(ip);
        const failures = account.failed_attempts + 1;
        await securityEvent(query, ctx.req, 'failed_step_up', ctx.account.id);
        if (failures >= ctx.limits.lockoutThreshold) {
          // Repeated wrong confirmations end every session of this account.
          await query(`update nexora_admin.accounts set failed_attempts = 0, locked_until = now() + make_interval(mins => $2) where id = $1`, [ctx.account.id, ctx.limits.lockoutMinutes]);
          await query('delete from nexora_admin.sessions where account_id = $1', [ctx.account.id]);
          await securityEvent(query, ctx.req, 'account_locked', ctx.account.id, 'wrong confirmations');
          return { locked: true };
        }
        await query('update nexora_admin.accounts set failed_attempts = $2 where id = $1', [ctx.account.id, failures]);
        return { wrong: true };
      }
      await query('update nexora_admin.accounts set failed_attempts = 0 where id = $1', [ctx.account.id]);
      await query('update nexora_admin.sessions set step_up_at = now() where id = $1', [ctx.sessionId]);
      await securityEvent(query, ctx.req, 'step_up', ctx.account.id);
      return { ok: true };
    }).then(result => {
      if (result.locked) throw new ApiError(401, 'admin_session_expired', 'Too many wrong secret codes. You have been signed out and the account is locked for a while.');
      if (result.wrong) throw refuse();
      return { ok: true, valid_minutes: ctx.limits.stepUpMinutes };
    });
  }

  async function logout(ctx) {
    await run(async query => {
      await query('delete from nexora_admin.sessions where id = $1', [ctx.sessionId]);
      await securityEvent(query, ctx.req, 'sign_out', ctx.account.id);
    });
    return { ok: true };
  }

  async function sessionInfo(ctx) {
    const school = await run(query => settings(query, 'school'));
    return { admin: ctx.account, school_name: school.name || '', idle_minutes: ctx.limits.idleMinutes, step_up_minutes: ctx.limits.stepUpMinutes };
  }

  const actions = createAdminActions({
    db, config, log, push, run, one, rows, settings, security, audit, securityEvent, need, needPrimary, needStepUp, can,
    saveStudentAccount, publicAccount, generateCode, hashCode,
    input: { text, longText, email, phone, id, uuid, date, list, audience, cardUid, validPassword, STUDENT_CODE },
  });

  // POST /api/admin/<name>
  async function handle(req, name, body) {
    if (name === 'auth-school') return authSchool(req, body);
    if (name === 'auth-login') return authLogin(req, body);
    if (name === 'auth-secret') return authSecret(req, body);
    const action = actions[name];
    if (!action && !['session', 'logout', 'step-up'].includes(name)) throw new ApiError(404, 'not_found', 'Not found.');
    const ctx = await authenticate(req);
    if (name === 'session') return sessionInfo(ctx);
    if (name === 'logout') return logout(ctx);
    if (name === 'step-up') return stepUp(ctx, body);
    return action(ctx, body);
  }

  return { handle };
}
