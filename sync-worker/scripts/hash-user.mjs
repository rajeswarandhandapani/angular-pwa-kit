import { createInterface } from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import {
  SERVER_PBKDF2_ITERATIONS,
  base64Encode,
  base64UrlEncode,
  deriveClientAuthProof,
  deriveServerHash,
} from '../src/crypto.ts';

function parseArgs(argv) {
  const args = { user: '', password: '', existing: '', jwtOnly: false };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === '--user' && argv[i + 1]) args.user = argv[++i];
    else if (flag === '--password' && argv[i + 1]) args.password = argv[++i];
    else if (flag === '--existing' && argv[i + 1]) args.existing = argv[++i];
    else if (flag === '--jwt-secret') args.jwtOnly = true;
  }
  return args;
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
        if (ch === '\u007f' || ch === '\b') {
          chars.pop();
        } else {
          chars.push(ch);
        }
      }
    };
    const chars = [];
    input.setRawMode(true);
    input.resume();
    input.on('data', onData);
  });
}

async function buildUserRecord(userId, password) {
  const authProof = await deriveClientAuthProof(userId, password);
  const saltBytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
  const salt = base64Encode(saltBytes);
  const hashBytes = await deriveServerHash(authProof, salt, SERVER_PBKDF2_ITERATIONS);
  return {
    salt,
    hash: base64Encode(hashBytes),
    iterations: SERVER_PBKDF2_ITERATIONS,
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const jwtBytes = globalThis.crypto.getRandomValues(new Uint8Array(32));
  const jwtSecret = base64UrlEncode(jwtBytes);

  if (args.jwtOnly) {
    console.log(jwtSecret);
    return;
  }

  const users = args.existing ? JSON.parse(args.existing) : {};

  if (args.user && args.password) {
    const normalized = args.user.trim().toLowerCase();
    users[normalized] = await buildUserRecord(normalized, args.password);
  } else {
    const rl = createInterface({ input, output });
    try {
      while (true) {
        const rawUser = args.user || (await rl.question('Enter userId (e.g. rajes): '));
        const normalized = rawUser.trim().toLowerCase();
        if (!normalized) {
          console.error('userId cannot be empty.');
          if (args.user) process.exit(1);
          continue;
        }

        rl.pause();
        const password = args.password || (await promptHidden(`Enter password for "${normalized}": `));
        if (!password) {
          console.error('Password cannot be empty.');
          if (args.password) process.exit(1);
          rl.resume();
          continue;
        }

        users[normalized] = await buildUserRecord(normalized, password);
        console.log(`Added hash record for "${normalized}".`);

        if (args.user) break;
        rl.resume();
        const more = (await rl.question('Add another user? (y/N): ')).trim().toLowerCase();
        if (more !== 'y' && more !== 'yes') break;
      }
    } finally {
      rl.close();
    }
  }

  console.log('\n--- Paste this value when prompted by: npx.cmd wrangler secret put AUTH_USERS_JSON ---');
  console.log(JSON.stringify(users));
  console.log('\n--- Paste this value when prompted by: npx.cmd wrangler secret put JWT_SECRET ---');
  console.log(jwtSecret);
  console.log('');
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
