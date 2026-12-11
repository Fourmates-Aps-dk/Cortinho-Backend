import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { closeDb, makeUser, resetDb, startApp, withEnv } from "./helpers.js";
import { McpAuthError, type McpTokenVerifier } from "../../src/mcp/types.js";

const RESOURCE = "https://api.example.test/mcp";
const ON = { MCP_ENABLED: true, MCP_RESOURCE_URL: RESOURCE, MCP_ALLOWED_USERS: undefined };

// "Bearer good-<clerkId>" -> token for that Clerk user; "Bearer outage" -> Clerk down; anything else -> invalid/missing.
const verifier: McpTokenVerifier = async (auth) => {
  if (!auth) throw new McpAuthError("missing", "missing");
  if (auth === "Bearer outage") throw new Error("Clerk unreachable");
  const m = /^Bearer good-(.+)$/.exec(auth);
  if (!m) throw new McpAuthError("invalid", "invalid");
  return { clerkUserId: m[1], clientId: "client_x", issuedAt: new Date() };
};

let app: Awaited<ReturnType<typeof startApp>>;
before(async () => {
  await resetDb();
  app = await startApp({ mcpVerifier: verifier });
});
after(async () => {
  await app.close();
  await resetDb();
  await closeDb();
});

const post = (headers: Record<string, string> = {}, body: string = "{}") =>
  fetch(`${app.url}/mcp`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body });

test("disabled returns 404", async () => {
  await withEnv({ ...ON, MCP_ENABLED: false }, async () => {
    const res = await post({ authorization: "Bearer good-x" });
    assert.equal(res.status, 404);
    assert.equal(((await res.json()) as any).error.code, "NOT_FOUND");
    assert.equal((await fetch(`${app.url}/.well-known/oauth-protected-resource/mcp`)).status, 404);
  });
});

test("foreign origin is 403", async () => {
  await withEnv(ON, async () => {
    const res = await post({ origin: "https://evil.example", authorization: "Bearer good-x" });
    assert.equal(res.status, 403);
    assert.equal(res.headers.get("access-control-allow-origin"), null);
  });
});

test("allowed origin gets cors for that origin only", async () => {
  const u = await makeUser();
  await withEnv(ON, async () => {
    const res = await post({ origin: "https://claude.ai", authorization: `Bearer good-${u.clerkId}` });
    assert.equal(res.status, 406); // passed every gate, reached the MCP transport (which wants an Accept header)
    assert.equal(res.headers.get("access-control-allow-origin"), "https://claude.ai");
    assert.equal(res.headers.get("access-control-allow-credentials"), null);

    const pre = await fetch(`${app.url}/mcp`, { method: "OPTIONS", headers: { origin: "https://claude.ai" } });
    assert.equal(pre.status, 204);
    assert.equal(pre.headers.get("access-control-allow-origin"), "https://claude.ai");
    assert.equal(pre.headers.get("access-control-allow-credentials"), null);
  });
});

test("no token is 401 with resource metadata", async () => {
  await withEnv(ON, async () => {
    const res = await post();
    assert.equal(res.status, 401);
    assert.equal(
      res.headers.get("www-authenticate"),
      'Bearer resource_metadata="https://api.example.test/.well-known/oauth-protected-resource/mcp"',
    );
    const bad = await post({ authorization: "Bearer nope" });
    assert.equal(bad.status, 401);
    assert.equal(
      bad.headers.get("www-authenticate"),
      'Bearer resource_metadata="https://api.example.test/.well-known/oauth-protected-resource/mcp", error="invalid_token"',
    );
  });
});

function getWithHost(path: string, host: string): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(`${app.url}${path}`, { method: "POST", headers: { host, "content-type": "application/json" } }, (res) => {
      let body = "";
      res.on("data", (c) => (body += c));
      res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers, body }));
    });
    req.on("error", reject);
    req.end("{}");
  });
}

test("metadata url ignores Host header", async () => {
  await withEnv(ON, async () => {
    const res = await getWithHost("/mcp", "evil.example");
    assert.equal(res.status, 401);
    assert.match(res.headers["www-authenticate"] as string, /^Bearer resource_metadata="https:\/\/api\.example\.test\//);
    assert.doesNotMatch(res.headers["www-authenticate"] as string, /evil/);
  });
});

test("protected resource metadata is built from MCP_RESOURCE_URL, not Host", async () => {
  const prev = process.env.CLERK_PUBLISHABLE_KEY;
  // Dummy key (base64 of "example.clerk.accounts.dev$"); the handlers read process.env, not our env object.
  process.env.CLERK_PUBLISHABLE_KEY = `pk_test_${Buffer.from("example.clerk.accounts.dev$").toString("base64")}`;
  try {
    await withEnv(ON, async () => {
      const res = await new Promise<{ status: number; body: string }>((resolve, reject) => {
        http
          .get(`${app.url}/.well-known/oauth-protected-resource/mcp`, { headers: { host: "evil.example" } }, (r) => {
            let body = "";
            r.on("data", (c) => (body += c));
            r.on("end", () => resolve({ status: r.statusCode!, body }));
          })
          .on("error", reject);
      });
      assert.equal(res.status, 200);
      const meta = JSON.parse(res.body);
      assert.equal(meta.resource, RESOURCE);
      assert.deepEqual(meta.authorization_servers, ["https://example.clerk.accounts.dev"]);
      const pre = await fetch(`${app.url}/.well-known/oauth-authorization-server`, { method: "OPTIONS" });
      assert.equal(pre.status, 200); // route is mounted (a GET would call Clerk over the network)
    });
  } finally {
    if (prev === undefined) delete process.env.CLERK_PUBLISHABLE_KEY;
    else process.env.CLERK_PUBLISHABLE_KEY = prev;
  }
});

test("user outside allowlist is 403", async () => {
  const allowed = await makeUser();
  const other = await makeUser();
  await withEnv({ ...ON, MCP_ALLOWED_USERS: ` ${allowed.id} , 9999` }, async () => {
    const no = await post({ authorization: `Bearer good-${other.clerkId}` });
    assert.equal(no.status, 403);
    const body = (await no.json()) as any;
    assert.equal(body.jsonrpc, "2.0");
    assert.equal(body.error.message, "Cortinho's AI connection isn't available for your account yet.");
    const yes = await post({ authorization: `Bearer good-${allowed.clerkId}` });
    assert.equal(yes.status, 406); // reached the MCP transport
  });
});

test("body over 256kb is 413", async () => {
  await withEnv(ON, async () => {
    const big = JSON.stringify({ pad: "x".repeat(300 * 1024) });
    const res = await post({ authorization: "Bearer good-x" }, big);
    assert.equal(res.status, 413);
  });
});

test("verifier outage is 503 without a challenge", async () => {
  await withEnv(ON, async () => {
    const res = await post({ authorization: "Bearer outage" });
    assert.equal(res.status, 503);
    assert.equal(res.headers.get("www-authenticate"), null);
    assert.equal(((await res.json()) as any).ok, false);
  });
});
