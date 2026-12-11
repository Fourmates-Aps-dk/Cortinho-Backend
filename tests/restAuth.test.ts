import { test, before } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import jwt from "jsonwebtoken";
import { cache, CacheKey } from "../src/cache/index.js";
import { env } from "../src/config/env.js";
import { isOAuthAccessToken, verifyClerkJwt } from "../src/middleware/auth.js";

const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const kid = "test-kid";

before(async () => {
  // The verifier reads the JWKS from the cache; seeding it keeps the test off the network.
  const jwk = { ...publicKey.export({ format: "jwk" }), kid };
  await cache.set(CacheKey.jwks(), { keys: [jwk] }, 60);
});

const sign = (payload: Record<string, unknown>, header: Record<string, unknown> = {}) =>
  jwt.sign({ sub: "user_1", sid: "sess_1", ...payload }, privateKey, {
    algorithm: "RS256",
    issuer: `https://${env.CLERK_INSTANCE}`,
    expiresIn: 60,
    header: { alg: "RS256", kid, ...header } as jwt.JwtHeader,
  });

test("REST auth accepts a session-like token", async () => {
  assert.equal(await verifyClerkJwt(sign({})), "user_1");
});

test("REST auth rejects OAuth access tokens (at+jwt header or client_id claim)", async () => {
  await assert.rejects(verifyClerkJwt(sign({}, { typ: "at+jwt" })));
  await assert.rejects(verifyClerkJwt(sign({}, { typ: "Application/AT+JWT" })));
  await assert.rejects(verifyClerkJwt(sign({ client_id: "oauth_app_1" })));
});

test("isOAuthAccessToken leaves ordinary JWTs alone", () => {
  assert.ok(!isOAuthAccessToken({ typ: "JWT" }, { sub: "u" }));
  assert.ok(!isOAuthAccessToken({}, null));
});
