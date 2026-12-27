// Makes today's backup of the live database: a Neon branch called daily-YYYY-MM-DD that deletes itself after KEEP_DAYS.
// Run once a day by .github/workflows/daily-backup.yml. It only ever creates a branch: it never changes or deletes one.
//   NEON_API_KEY=… NEON_PROJECT_ID=… node scripts/daily-backup.mjs
// Neon's free plan allows 10 branches in a project, so at most KEEP_DAYS daily copies exist at a time.
const { NEON_API_KEY: key, NEON_PROJECT_ID: project, NEON_API_URL: api = "https://console.neon.tech/api/v2" } = process.env;
const KEEP_DAYS = Number(process.env.KEEP_DAYS || 3);
const stop = (why) => { console.error(`Backup NOT made: ${why}`); process.exit(1); };
if (!key || !project) stop("NEON_API_KEY and NEON_PROJECT_ID must both be set");
if (!Number.isInteger(KEEP_DAYS) || KEEP_DAYS < 1 || KEEP_DAYS > 30) stop("KEEP_DAYS must be a whole number from 1 to 30");

const now = new Date(), name = `daily-${now.toISOString().slice(0, 10)}`;
const expires_at = new Date(now.getTime() + KEEP_DAYS * 86_400_000).toISOString().replace(/\.\d+Z$/, "Z");
const call = async (path, body) => {
  const r = await fetch(`${api}/projects/${encodeURIComponent(project)}${path}`, {
    method: body ? "POST" : "GET", signal: AbortSignal.timeout(30_000),
    headers: { Accept: "application/json", Authorization: `Bearer ${key}`, ...(body && { "Content-Type": "application/json" }) },
    body: body && JSON.stringify(body),
  }).catch((e) => stop(`no answer from Neon (${e.name})`));
  return { status: r.status, data: await r.json().catch(() => ({})) };
};

// No parent_id: Neon copies the project's default branch, which is production.
const made = await call("/branches", { branch: { name, expires_at } });
if (made.status === 409) { console.log(`${name} is already there: nothing to do`); process.exit(0); }
if (made.status >= 300 || !made.data.branch?.id) stop(`Neon answered ${made.status}: ${made.data.message || "no reason given"}`);
// Read it back: a backup that doesn't exist, or that would never delete itself, must not look like a success.
const { data } = await call(`/branches/${encodeURIComponent(made.data.branch.id)}`);
if (data.branch?.name !== name) stop("the new branch can't be read back");
if (!data.branch.expires_at) stop(`${name} was made but has no delete date: set one in Neon, or the 10-branch limit fills up`);
console.log(`Backup made: ${name}, deletes itself on ${data.branch.expires_at}`);
