// Admin Hub set-up, run on the server (never from a browser):
//
//   npm run admin:setup                         first time: creates the school code and the
//                                               primary administrator, and prints their codes once
//   npm run admin:setup -- --school-code=CODE   choose the school code instead of generating one
//   npm run admin:setup -- --name="Principal"   the primary administrator's display name
//   npm run admin:setup -- --reset-primary      recovery: new login and secret codes for the
//                                               primary administrator (unlocks it, ends its sessions)
//   npm run admin:setup -- --reset-school-code  recovery: a new school code
//
// Codes are stored only as bcrypt hashes. Write them down when they are
// printed: they cannot be shown again, only replaced.
import pg from 'pg';
import { generateCode, hashCode, ADMIN_PERMISSIONS } from '../src/admin.js';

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
  const schema = await one("select to_regclass('nexora_admin.accounts') as ok");
  if (!schema.ok) throw new Error('The Admin Hub tables are missing. Run: npm run db:migrate');

  const printed = [];
  const school = await one("select value from nexora_admin.settings where key = 'school_code'");
  if (!school || args['reset-school-code'] || args['school-code']) {
    if (school && args['school-code'] && !args['reset-school-code']) {
      throw new Error('A school code is already set. Add --reset-school-code to replace it.');
    }
    const code = typeof args['school-code'] === 'string' ? args['school-code'].trim().toUpperCase() : generateCode('SCH', 3, 4);
    if (!/^[A-Z0-9-]{8,60}$/.test(code)) throw new Error('The school code must be 8 to 60 letters, digits or hyphens.');
    await client.query(`insert into nexora_admin.settings (key, value) values ('school_code', $1::text::jsonb)
                        on conflict (key) do update set value = excluded.value, updated_at = now()`, [JSON.stringify({ hash: await hashCode(code) })]);
    printed.push(['School code (level 1)', code]);
  }

  const primary = await one('select id, display_name from nexora_admin.accounts where is_primary');
  if (!primary || args['reset-primary']) {
    const loginCode = generateCode('ADM', 2, 4);
    const secretCode = generateCode('', 4, 4);
    const [loginHash, secretHash] = await Promise.all([hashCode(loginCode), hashCode(secretCode)]);
    const name = typeof args.name === 'string' && args.name.trim().length >= 2 ? args.name.trim().slice(0, 80) : (primary?.display_name || 'Primary administrator');
    if (primary) {
      await client.query(`update nexora_admin.accounts set display_name = $2, login_code_hash = $3, secret_code_hash = $4, active = true,
                                 failed_attempts = 0, locked_until = null, updated_at = now() where id = $1`, [primary.id, name, loginHash, secretHash]);
      await client.query('delete from nexora_admin.sessions where account_id = $1', [primary.id]);
    } else {
      await client.query(`insert into nexora_admin.accounts (display_name, login_code_hash, secret_code_hash, is_primary, permissions)
                          values ($1, $2, $3, true, $4)`, [name, loginHash, secretHash, ADMIN_PERMISSIONS]);
    }
    await client.query(`insert into nexora_admin.security_events (kind, detail) values ('setup', $1)`, [primary ? 'primary codes reset on the server' : 'primary administrator created on the server']);
    printed.push(['Administrator', name], ['Admin login code (level 2)', loginCode], ['Secret code (level 3)', secretCode]);
  }

  if (!printed.length) {
    console.log('The Admin Hub is already set up. Use --reset-primary or --reset-school-code to issue new codes.');
  } else {
    console.log('\nNEXORA Admin Hub codes. Write them down now: they are not stored and cannot be shown again.\n');
    for (const [label, value] of printed) console.log(`  ${label.padEnd(28)} ${value}`);
    console.log('\nSign in at admin.html on the NEXORA website. Never put these codes in source files, chats or e-mail.\n');
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  await client.end();
}
