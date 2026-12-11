#!/usr/bin/env node
// Generates idempotent D1 SQL statements for seeding/promoting users locally without exposing raw passwords.

import { createInterface } from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import {
  createServerPasswordRecord,
  deriveClientAuthProof,
} from '../src/crypto.ts';

function parseArgs(argv) {
  const args = { user: '', name: '', password: '', role: 'admin', promote: false };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === '--user' && argv[i + 1]) args.user = argv[++i];
    else if (flag === '--name' && argv[i + 1]) args.name = argv[++i];
    else if (flag === '--password' && argv[i + 1]) args.password = argv[++i];
    else if (flag === '--role' && argv[i + 1]) args.role = argv[++i];
    else if (flag === '--promote') args.promote = true;
  }
  return args;
}

function sqlString(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

async function promptHidden(promptText) {
  if (!input.isTTY || !output.isTTY) {
    const rl = createInterface({ input, output });
    const ans = await rl.question(promptText);
    rl.close();
    return ans;
  }

  output.write(promptText);
  return new Promise(resolve => {
    const chars = [];
    const onData = chunk => {
      const str = chunk.toString('utf8');
      for (const ch of str) {
        if (ch === '\r' || ch === '\n') {
          input.setRawMode(false);
          input.pause();
          input.removeListener('data', onData);
          output.write('\n');
          resolve(chars.join(''));
          return;
        }
        if (ch === '\u0003') {
          input.setRawMode(false);
          output.write('\n');
          process.exit(1);
        }
        if (ch === '\u007f' || ch === '\b') chars.pop();
        else chars.push(ch);
      }
    };
    input.setRawMode(true);
    input.resume();
    input.on('data', onData);
  });
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const rl = createInterface({ input, output });
  try {
    const rawUser = args.user || (await rl.question('Enter userId: '));
    const userId = rawUser.trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9._-]{1,31}$/.test(userId)) {
      throw new Error('userId must be 2–32 chars of lowercase letters, digits, ".", "_", or "-".');
    }

    if (args.promote) {
      const sql = `UPDATE users SET role = 'admin', updated_at = ${Date.now()} WHERE user_id = ${sqlString(userId)};`;
      console.log('\nRun with Wrangler D1:');
      console.log(`npx wrangler d1 execute pwa-sync-db --remote --command "${sql}"\n`);
      return;
    }

    const defaultName = userId[0].toUpperCase() + userId.slice(1);
    const displayName = (args.name || (await rl.question(`Display name [${defaultName}]: `))).trim() || defaultName;
    const role = args.role === 'user' ? 'user' : 'admin';

    rl.pause();
    const password = args.password || (await promptHidden(`Password for "${userId}": `));
    if (!password) throw new Error('Password cannot be empty.');

    const authProof = await deriveClientAuthProof(userId, password);
    const rec = await createServerPasswordRecord(authProof);
    const now = Date.now();
    const sql =
      `INSERT INTO users (user_id, display_name, role, salt, password_hash, iterations, token_version, disabled, created_at, updated_at) ` +
      `VALUES (${sqlString(userId)}, ${sqlString(displayName)}, ${sqlString(role)}, ${sqlString(rec.salt)}, ${sqlString(rec.hash)}, ${rec.iterations}, 1, 0, ${now}, ${now}) ` +
      `ON CONFLICT(user_id) DO UPDATE SET display_name = excluded.display_name, role = excluded.role, salt = excluded.salt, password_hash = excluded.password_hash, iterations = excluded.iterations, token_version = users.token_version + 1, disabled = 0, updated_at = excluded.updated_at;`;

    console.log('\n--- Run locally or remotely with Wrangler D1 ---');
    console.log(`npx wrangler d1 execute pwa-sync-db --remote --command "${sql}"\n`);
  } finally {
    rl.close();
  }
}

main().catch(err => {
  console.error(err.message || err);
  process.exit(1);
});
