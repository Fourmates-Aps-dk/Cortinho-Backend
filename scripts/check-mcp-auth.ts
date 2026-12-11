// Live acceptance check for MCP token verification (spec section 7.2). Needs real Clerk keys and:
//   MCP_TEST_TOKEN        a valid OAuth access token for MCP_RESOURCE_URL (connect MCP Inspector to a temporary /mcp)
//   MCP_TEST_SESSION_JWT  a normal Clerk session JWT copied from the web app
//   MCP_TEST_OTHER_AUD_TOKEN  a valid OAuth token minted for a different resource URL
// Run: MCP_ENABLED=true pnpm tsx scripts/check-mcp-auth.ts
// Key rotation is not tested here: Clerk's verifier refetches JWKS for an unknown kid (see the phase 0 notes).
import "../src/config/env.js";
import { verifyClerkJwt } from "../src/middleware/auth.js";
import { verifyMcpToken } from "../src/mcp/verifyToken.js";

const token = process.env.MCP_TEST_TOKEN;
const sessionJwt = process.env.MCP_TEST_SESSION_JWT;
const otherAud = process.env.MCP_TEST_OTHER_AUD_TOKEN;
if (!token || !sessionJwt) {
  console.error("Set MCP_TEST_TOKEN and MCP_TEST_SESSION_JWT");
  process.exit(2);
}

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
const [h, p, s] = token.split(".");
const header = JSON.parse(Buffer.from(h, "base64url").toString());
const payload = JSON.parse(Buffer.from(p, "base64url").toString());
const now = Math.floor(Date.now() / 1000);
// Re-signed payload variants keep the original signature, so they must fail on signature or on the claim.
const withPayload = (changes: Record<string, unknown>) => `${h}.${b64({ ...payload, ...changes })}.${s}`;
const flipped = `${h}.${p}.${(s[0] === "A" ? "B" : "A") + s.slice(1)}`;

let failed = 0;
async function rejects(name: string, t: string | undefined) {
  if (t === undefined) { failed++; return console.log(`FAIL ${name}: no test token provided (set MCP_TEST_OTHER_AUD_TOKEN)`); }
  try { await verifyMcpToken(`Bearer ${t}`); failed++; console.log(`FAIL ${name}: accepted`); }
  catch (e) { console.log(`PASS ${name} (${(e as Error).message})`); }
}

async function main() {
  try {
    const v = await verifyMcpToken(`Bearer ${token}`);
    console.log("PASS valid token accepted");
    const ok = !!v.clerkUserId && !!v.clientId && v.issuedAt instanceof Date && !Number.isNaN(+v.issuedAt);
    if (!ok) failed++;
    console.log(`${ok ? "PASS" : "FAIL"} clerkUserId and clientId present`, { clerkUserId: v.clerkUserId, clientId: v.clientId, issuedAt: v.issuedAt });
  } catch (e) { failed++; console.log("FAIL valid token accepted:", (e as Error).message); }

  await rejects("wrong issuer rejected", withPayload({ iss: "https://evil.example.com" }));
  await rejects("flipped signature byte rejected", flipped);
  await rejects("alg none rejected", `${b64({ ...header, alg: "none" })}.${p}.`);
  await rejects("alg HS256 rejected", `${b64({ ...header, alg: "HS256" })}.${p}.${s}`);
  await rejects("expired rejected", withPayload({ exp: now - 3600 }));
  await rejects("nbf in the future rejected", withPayload({ nbf: now + 3600 }));
  await rejects("wrong audience rejected", otherAud);
  await rejects("session JWT rejected", sessionJwt);
  await rejects("garbage string rejected", "not-a-token");

  // The REST verifier (requireAuth) must refuse the MCP OAuth token: same keys and issuer, but no grant check there.
  try { await verifyClerkJwt(token!); failed++; console.log("FAIL MCP token rejected by REST requireAuth: accepted"); }
  catch (e) { console.log(`PASS MCP token rejected by REST requireAuth (${(e as Error).message})`); }

  console.log(failed ? `\n${failed} check(s) FAILED` : "\nall checks passed");
  process.exit(failed ? 1 : 0);
}

main();
