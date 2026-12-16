// Principal Hub set-up, run with database access on the server (never from a browser):
//
//   npm run principal:setup                          first time: creates the school code and the
//                                                    principal's login and secret codes, printed once
//   npm run principal:setup -- --name="Mrs Rao"      the principal's name as shown in the hub
//   npm run principal:setup -- --school-code=CODE    choose the school code instead of generating one
//   npm run principal:setup -- --reset-principal     recovery: new login and secret codes for the
//                                                    principal (unlocks the account, ends its sessions)
//   npm run principal:setup -- --reset-school-code   recovery: a new school code
//
// Codes from .env (git-ignored, never committed): when PRINCIPAL_SCHOOL_CODE,
// PRINCIPAL_LOGIN_CODE and PRINCIPAL_SECRET_CODE are set, they are used instead
// of generated ones (first set-up, or with the reset flags above).
//
// Lost codes: put the three new codes in .env and run
//   npm run principal:setup -- --reset-principal --reset-school-code
// This also works on a database that does not have the Principal Hub
// migrations yet (the current server): the hub signs in with the same codes.
//
// Codes are hashed inside the database (nexora_admin.hash_code), the same way
// the Principal Hub checks them. They are never stored readable: write them
// down when they are printed; afterwards they can only be replaced.
import pg from 'pg';
import { pathToFileURL } from 'node:url';

// query(sql, params) → { rows }. Runs inside the caller's transaction.
export async function setupPrincipal(query, args = {}) {
  const one = async (sql, params) => (await query(sql, params)).rows[0] ?? null;
  // The updated database (auth_principal) or the one before it (auth_school):
  // both keep the codes in the same tables, hashed by the same functions.
  const ready = await one(`select (to_regprocedure('nexora_admin.auth_principal(jsonb)') is not null or to_regprocedure('nexora_admin.auth_school(jsonb)') is not null)
                                  and to_regprocedure('nexora_admin.lookup_hash(text)') is not null as ok`);
  if (!ready?.ok) throw new Error('The Principal Hub database functions are missing. Run: npm run db:migrate');

  const printed = [];
  const school = await one("select value ->> 'hash' as hash from nexora_admin.settings where key = 'school_code'");
  const schoolUsable = Boolean(school?.hash?.startsWith('sha256i$'));
  if (!schoolUsable || args['reset-school-code'] || (args['school-code'] && !args.fromEnv)) {
    if (schoolUsable && args['school-code'] && !args['reset-school-code'] && !args.fromEnv) {
      throw new Error('A school code is already set. Add --reset-school-code to replace it.');
    }
    const code = typeof args['school-code'] === 'string'
      ? args['school-code'].trim().toUpperCase()
      : (await one("select nexora_admin.generate_code('SCH', 3, 4) as code")).code;
    if (!/^[A-Z0-9-]{8,60}$/.test(code)) throw new Error('The school code must be 8 to 60 letters, digits or hyphens.');
    await query(`insert into nexora_admin.settings (key, value) values ('school_code', jsonb_build_object('hash', nexora_admin.hash_code($1)))
                 on conflict (key) do update set value = excluded.value, updated_at = now()`, [code]);
    printed.push(['School code (level 1)', code]);
  }

  const principal = await one(`select id, display_name, login_lookup is not null and secret_code_hash like 'sha256i$%' as usable
                               from nexora_admin.accounts where is_primary`);
  if (!principal || !principal.usable || args['reset-principal']) {
    const generated = await one("select nexora_admin.generate_code('PRN', 2, 4) as login, nexora_admin.generate_code('', 4, 4) as secret");
    const chosen = key => (typeof args[key] === 'string' ? args[key].trim().toUpperCase() : '');
    const login = chosen('login-code') || generated.login;
    const secret = chosen('secret-code') || generated.secret;
    for (const [label, code] of [['login', login], ['secret', secret]]) {
      if (!/^[A-Z0-9-]{8,60}$/.test(code)) throw new Error(`The principal ${label} code must be 8 to 60 letters, digits or hyphens.`);
    }
    const name = typeof args.name === 'string' && args.name.trim().length >= 2 ? args.name.trim().slice(0, 80) : (principal?.display_name || 'Principal');
    if (principal) {
      await query(`update nexora_admin.accounts set display_name = $2, login_code_hash = nexora_admin.hash_code($3), login_lookup = nexora_admin.lookup_hash($3),
                          secret_code_hash = nexora_admin.hash_code($4), active = true, failed_attempts = 0, locked_until = null, updated_at = now()
                   where id = $1`, [principal.id, name, login, secret]);
      await query('delete from nexora_admin.sessions where account_id = $1', [principal.id]);
    } else {
      await query(`insert into nexora_admin.accounts (display_name, login_code_hash, login_lookup, secret_code_hash, is_primary)
                   values ($1, nexora_admin.hash_code($2), nexora_admin.lookup_hash($2), nexora_admin.hash_code($3), true)`, [name, login, secret]);
    }
    await query(`insert into nexora_admin.security_events (kind, detail) values ('setup', $1)`,
      [principal ? 'principal codes reset with database access' : 'principal account created with database access']);
    printed.push(['Principal', name], ['Principal login code (level 2)', login], ['Principal secret code (level 3)', secret]);
  }
  return printed;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = Object.fromEntries(process.argv.slice(2).map(arg => {
    const [key, ...value] = arg.replace(/^--/, '').split('=');
    return [key, value.length ? value.join('=') : true];
  }));
  const fromEnv = { 'school-code': process.env.PRINCIPAL_SCHOOL_CODE, 'login-code': process.env.PRINCIPAL_LOGIN_CODE, 'secret-code': process.env.PRINCIPAL_SECRET_CODE };
  for (const [key, value] of Object.entries(fromEnv)) {
    if (value && value.trim() && args[key] === undefined) { args[key] = value; args.fromEnv = true; }
  }
  if (!process.env.DATABASE_URL) {
    console.error('DATABASE_URL is not set. Put it in .env or the environment.');
    process.exit(1);
  }
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try {
    await client.query('begin');
    const printed = await setupPrincipal((sql, params) => client.query(sql, params), args);
    await client.query('commit');
    if (!printed.length) {
      console.log('The Principal Hub is already set up. Use --reset-principal or --reset-school-code to issue new codes.');
    } else {
      console.log('\nNEXORA Principal Hub codes. Write them down now: they are not stored and cannot be shown again.\n');
      for (const [label, value] of printed) console.log(`  ${label.padEnd(34)} ${value}`);
      console.log('\nSign in at principal.html on the NEXORA website. Never put these codes in source files, chats or e-mail.\n');
    }
  } catch (error) {
    await client.query('rollback').catch(() => {});
    console.error(error.message);
    process.exitCode = 1;
  } finally {
    await client.end();
  }
}
