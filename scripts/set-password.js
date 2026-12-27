'use strict';

/** Sets the site's login: npm run set-password [username]. The password is read from the keyboard, or from a pipe. */
const path = require('node:path');
const readline = require('node:readline');
const { savePassword } = require('../src/server/login');

async function askPassword() {
  const tty = process.stdin.isTTY;
  const rl = readline.createInterface({ input: process.stdin, output: tty ? process.stdout : undefined, terminal: tty });
  if (tty) {
    process.stdout.write('New password: ');
    rl._writeToOutput = () => {}; // nothing is shown while typing
  }
  const line = await new Promise(resolve => {
    rl.once('line', resolve);
    rl.once('close', () => resolve(''));
  });
  rl.close();
  if (tty) process.stdout.write('\n');
  return line;
}

(async () => {
  const user = process.argv[2] || 'admin';
  await savePassword(path.resolve('data/site-login.json'), user, await askPassword());
  console.log(`Saved the login for ${user}. Restart the site to use it; every device has to log in again.`);
})().catch(err => {
  console.error(err.message);
  process.exit(1);
});
