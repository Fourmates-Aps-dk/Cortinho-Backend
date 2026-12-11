// `pnpm test:db:push`: drizzle-kit push --force, but only against a local database.
// Checks both URLs from .env.test AND the URL drizzle.config.ts will actually resolve
// (it calls dotenv.config(), which could otherwise pull in .env, the hosted DB).
import { spawnSync } from "node:child_process";
import { assertLocalUrl } from "../tests/integration/helpers.js";

const { DATABASE_URL, DIRECT_URL } = process.env;
assertLocalUrl(DATABASE_URL);
assertLocalUrl(DIRECT_URL);

import("../drizzle.config.js").then(({ default: config }) => {
  assertLocalUrl((config.dbCredentials as { url: string }).url);
  const bin = new URL("../node_modules/drizzle-kit/bin.cjs", import.meta.url).pathname;
  const r = spawnSync(process.execPath, [bin, "push", "--force"], { stdio: "inherit", env: process.env });
  process.exit(r.status ?? 1);
});
