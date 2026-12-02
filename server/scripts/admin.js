// Admin Hub set-up, run with database access (never from a browser):
//
//   npm run admin:setup                         first time: creates the school code and the
//                                               primary administrator, and prints their codes once
//   npm run admin:setup -- --school-code=CODE   choose the school code instead of generating one
//   npm run admin:setup -- --name="Principal"   the primary administrator's display name
//   npm run admin:setup -- --reset-primary      recovery: new login and secret codes for the
//                                               primary administrator (unlocks it, ends its sessions)
//   npm run admin:setup -- --reset-school-code  recovery: a new school code
//
// Codes are hashed inside the database (nexora_admin.hash_code), the same way
// the Admin Hub checks them. Write them down when they are printed: they
// cannot be shown again, only replaced.
import pg from 'pg';

const args = Object.fromEntries(process.argv.slice(2).map(arg => {
  const [key, ...value] = arg.replace(/^--/, '').split('=');
  return [key, value.length ? value.join('=') : true];
}));

if (!process.env.DATABASE_URL) {
  console.error('DATABASE_URL is not set. Put it in .env or the environment.');
  process.exit(1);
}

const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
await client.connect();
const one = async (sql, params) => (await client.query(sql, params)).rows[0] ?? null;

try {
  const ready = await one("select to_regprocedure('public.nexora_admin_api(text,text,jsonb)') as ok");
  if (!ready.ok) throw new Error('The Admin Hub database functions are missing. Run: npm run db:migrate');
  await client.query('begin');

  const printed = [];
  const school = await one("select value ->> 'hash' as hash from nexora_admin.settings where key = 'school_code'");
  const schoolUsable = school?.hash?.startsWith('sha256i$');
  if (!schoolUsable || args['reset-school-code'] || args['school-code']) {
    if (schoolUsable && args['school-code'] && !args['reset-school-code']) {
      throw new Error('A school code is already set. Add --reset-school-code to replace it.');
    }
    const code = typeof args['school-code'] === 'string'
      ? args['school-code'].trim().toUpperCase()
      : (await one("select nexora_admin.generate_code('SCH', 3, 4) as code")).code;
    if (!/^[A-Z0-9-]{8,60}$/.test(code)) throw new Error('The school code must be 8 to 60 letters, digits or hyphens.');
    await client.query(`insert into nexora_admin.settings (key, value) values ('school_code', jsonb_build_object('hash', nexora_admin.hash_code($1)))
                        on conflict (key) do update set value = excluded.value, updated_at = now()`, [code]);
    printed.push(['School code (level 1)', code]);
  }

  const primary = await one('select id, display_name, login_lookup is not null and secret_code_hash like $1 as usable from nexora_admin.accounts where is_primary', ['sha256i$%']);
  if (!primary || !primary.usable || args['reset-primary']) {
    const { login, secret } = await one("select nexora_admin.generate_code('ADM', 2, 4) as login, nexora_admin.generate_code('', 4, 4) as secret");
    const name = typeof args.name === 'string' && args.name.trim().length >= 2 ? args.name.trim().slice(0, 80) : (primary?.display_name || 'Primary administrator');
    if (primary) {
      await client.query(`update nexora_admin.accounts set display_name = $2, login_code_hash = nexora_admin.hash_code($3), login_lookup = nexora_admin.lookup_hash($3),
                                 secret_code_hash = nexora_admin.hash_code($4), active = true, failed_attempts = 0, locked_until = null, updated_at = now()
                          where id = $1`, [primary.id, name, login, secret]);
      await client.query('delete from nexora_admin.sessions where account_id = $1', [primary.id]);
    } else {
      await client.query(`insert into nexora_admin.accounts (display_name, login_code_hash, login_lookup, secret_code_hash, is_primary)
                          values ($1, nexora_admin.hash_code($2), nexora_admin.lookup_hash($2), nexora_admin.hash_code($3), true)`, [name, login, secret]);
    }
    await client.query(`insert into nexora_admin.security_events (kind, detail) values ('setup', $1)`,
      [primary ? 'primary codes reset with database access' : 'primary administrator created with database access']);
    printed.push(['Administrator', name], ['Admin login code (level 2)', login], ['Secret code (level 3)', secret]);
  }
  await client.query('commit');

  if (!printed.length) {
    console.log('The Admin Hub is already set up. Use --reset-primary or --reset-school-code to issue new codes.');
  } else {
    console.log('\nNEXORA Admin Hub codes. Write them down now: they are not stored and cannot be shown again.\n');
    for (const [label, value] of printed) console.log(`  ${label.padEnd(28)} ${value}`);
    console.log('\nSign in at admin.html on the NEXORA website. Never put these codes in source files, chats or e-mail.\n');
  }
} catch (error) {
  await client.query('rollback').catch(() => {});
  console.error(error.message);
  process.exitCode = 1;
} finally {
  await client.end();
}
