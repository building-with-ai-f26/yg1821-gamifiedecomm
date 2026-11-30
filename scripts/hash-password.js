// Turns an admin password into the hash for ADMIN_PASSWORD_HASH (in .env locally, in Render's Environment on the live site).
// Usage: node scripts/hash-password.js   (asks for the password without showing it; prints only the hash)
import readline from "node:readline";
import { hashPassword } from "../lib/auth.js";

const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
let muted = false;
rl._writeToOutput = (s) => { if (!muted) process.stdout.write(s); }; // hide what you type
rl.question("Admin password (min 8 characters): ", (pw) => {
  rl.close();
  process.stdout.write("\n");
  if (String(pw).length < 8) { console.error("Too short: use at least 8 characters."); process.exit(1); }
  console.log(`\nADMIN_PASSWORD_HASH=${hashPassword(pw)}`);
});
muted = true;
