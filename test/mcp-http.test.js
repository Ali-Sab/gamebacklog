"use strict";

// MCP HTTP integration test — supertest against the real Express app, no
// network. Auth: test RSA keypair from helpers.js, audience "mcp" (verifyMcpToken).
// Data: real sqlite db in a throwaway DATA_DIR, like games.test.js.
//
// The handshake is sequential by design: initialize mints the session, every
// later request reuses its mcp-session-id. Jest runs these tests serially in
// declaration order.

const os      = require("os");
const fs      = require("fs");
const path    = require("path");
const crypto  = require("crypto");
const jwt     = require("jsonwebtoken");
const request = require("supertest");

const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "gamebacklog-mcp-test-"));
process.env.DATA_DIR = DATA_DIR;
process.env.NODE_ENV = "test";

const { app } = require("../server/app");
const { setupAndLogin, setupMcpLogin, getTestIssuer } = require("./helpers");
const { readPending } = require("../server/db");

const PROTOCOL_VERSION = "2025-03-26"; // in the SDK's SUPPORTED_PROTOCOL_VERSIONS
const ACCEPT = "application/json, text/event-stream";

let mcpToken;
let apiToken;
let sessionId;

beforeAll(() => {
  mcpToken = setupMcpLogin().accessToken; // aud: "mcp"
  apiToken = setupAndLogin().accessToken; // aud: "gamebacklog"
});

afterAll(() => fs.rmSync(DATA_DIR, { recursive: true, force: true }));

// Headers every post-initialize request must carry.
function mcpHeaders() {
  return {
    Authorization: `Bearer ${mcpToken}`,
    Accept: ACCEPT,
    "Mcp-Session-Id": sessionId,
    "Mcp-Protocol-Version": PROTOCOL_VERSION,
  };
}

// StreamableHTTPServerTransport (SDK 1.32.x, no enableJsonResponse) answers each
// JSON-RPC request with one SSE frame: "event: message\ndata: {...}\n\n".
// The transport closes the stream after the response (send() -> cleanup), so
// supertest sees a terminated response — no keep-alive frames interleave.
function parseSse(res) {
  const messages = res.text
    .split("\n\n")
    .map((block) =>
      block.split("\n").filter((l) => l.startsWith("data: ")).map((l) => l.slice(6)).join("")
    )
    .filter((d) => d !== "")
    .map(JSON.parse);
  if (messages.length !== 1) {
    throw new Error(`expected exactly one SSE data frame, got ${messages.length}: ${res.text}`);
  }
  return messages[0];
}

describe("POST /mcp handshake", () => {
  test("initialize returns server info and a session id", async () => {
    const res = await request(app)
      .post("/mcp")
      .set("Authorization", `Bearer ${mcpToken}`)
      .set("Accept", ACCEPT)
      .send({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: "jest", version: "1.0.0" },
        },
      })
      .expect(200)
      .expect("Content-Type", /text\/event-stream/);

    sessionId = res.headers["mcp-session-id"];
    expect(sessionId).toMatch(/^[0-9a-f]{32}$/); // sessionIdGenerator: 16 random bytes hex

    const msg = parseSse(res);
    expect(msg.jsonrpc).toBe("2.0");
    expect(msg.id).toBe(1);
    expect(msg.result.serverInfo).toEqual({ name: "gamebacklog", version: "1.0.0" });
    expect(msg.result.protocolVersion).toBe(PROTOCOL_VERSION);
    expect(msg.result.capabilities).toHaveProperty("tools");
  });

  test("notifications/initialized is accepted", async () => {
    await request(app)
      .post("/mcp")
      .set(mcpHeaders())
      .send({ jsonrpc: "2.0", method: "notifications/initialized" })
      .expect(202); // notification-only POST: no body, no SSE stream
  });

  test("tools/list exposes the read and suggest_* tools", async () => {
    const res = await request(app)
      .post("/mcp")
      .set(mcpHeaders())
      .send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} })
      .expect(200);

    const msg = parseSse(res);
    expect(msg.id).toBe(2);
    const names = msg.result.tools.map((t) => t.name);
    expect(names).toEqual(
      expect.arrayContaining([
        "get_game_library",
        "get_taste_profile",
        "suggest_reorder",
        "suggest_game_move",
        "suggest_profile_update",
        "suggest_game_edit",
        "suggest_new_game",
      ])
    );
    const move = msg.result.tools.find((t) => t.name === "suggest_game_move");
    expect(move.inputSchema.required).toEqual(["title", "fromCategory", "toCategory", "reason"]);
  });

  test("tools/call suggest_game_move queues a pending suggestion for the token subject", async () => {
    const res = await request(app)
      .post("/mcp")
      .set(mcpHeaders())
      .send({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "suggest_game_move",
          arguments: { title: "SOMA", fromCategory: "queue", toCategory: "played", reason: "Finished it" },
        },
      })
      .expect(200);

    const msg = parseSse(res);
    expect(msg.id).toBe(3);
    expect(msg.result.content[0].type).toBe("text");
    expect(msg.result.content[0].text).toBe(
      'Suggestion queued: move "SOMA" from queue to played. Awaiting user approval.'
    );

    // The suggestion landed in the pending table under the token's sub ("tester").
    const pending = readPending("tester");
    expect(pending).toHaveLength(1);
    expect(pending[0].type).toBe("game_move");
    expect(pending[0].status).toBe("pending");
    expect(pending[0].data.title).toBe("SOMA");
    expect(pending[0].data.toCategory).toBe("played");
    expect(pending[0].reason).toBe("Finished it");
  });

  // A second valid token must not drive a session it did not create. Runs before
  // the DELETE teardown so the session is still live.
  test("a token with a different subject cannot drive the session", async () => {
    const otherToken = setupMcpLogin({ sub: "other" }).accessToken;
    const res = await request(app)
      .post("/mcp")
      .set({
        Authorization: `Bearer ${otherToken}`,
        Accept: ACCEPT,
        "Mcp-Session-Id": sessionId,
        "Mcp-Protocol-Version": PROTOCOL_VERSION,
      })
      .send({ jsonrpc: "2.0", id: 4, method: "tools/list", params: {} })
      .expect(403);
    expect(res.body).toEqual({ error: "forbidden" });
  });

  test("DELETE /mcp terminates the session", async () => {
    await request(app).delete("/mcp").set(mcpHeaders()).expect(204);

    // Session gone: the router answers with the JSON-RPC session-not-found error.
    const res = await request(app)
      .post("/mcp")
      .set(mcpHeaders())
      .send({ jsonrpc: "2.0", id: 11, method: "tools/list", params: {} })
      .expect(404);
    expect(res.body.error.code).toBe(-32001);
  });
});

describe("/mcp auth guards", () => {
  test("requires a bearer token", async () => {
    const res = await request(app)
      .post("/mcp")
      .set("Accept", ACCEPT)
      .send({ jsonrpc: "2.0", id: 20, method: "tools/list", params: {} })
      .expect(401);
    expect(res.body.error).toBe("unauthorized");
    expect(res.headers["www-authenticate"]).toMatch(/^Bearer resource_metadata_url=/);
  });

  test("rejects a gamebacklog-audience API token", async () => {
    const res = await request(app)
      .post("/mcp")
      .set("Authorization", `Bearer ${apiToken}`)
      .set("Accept", ACCEPT)
      .send({ jsonrpc: "2.0", id: 21, method: "tools/list", params: {} })
      .expect(401);
    expect(res.body.error).toBe("invalid_token");
    expect(res.headers["www-authenticate"]).toBe('Bearer error="invalid_token"');
  });

  // Pins the signature check: a well-formed token with the right audience and
  // issuer, but signed by a key the server does not trust, must be rejected.
  // Issuer comes from getTestIssuer() so an issuer check added later cannot
  // take over the 401 and hide a signature-check bypass.
  test("rejects a token signed with an untrusted key", async () => {
    const { privateKey: throwawayKey } = crypto.generateKeyPairSync("rsa", {
      modulusLength: 2048,
      publicKeyEncoding:  { type: "spki",  format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    const forgedToken = jwt.sign(
      { sub: "tester", aud: "mcp", iss: getTestIssuer() },
      throwawayKey,
      { algorithm: "RS256", expiresIn: "1h" }
    );

    const res = await request(app)
      .post("/mcp")
      .set("Authorization", `Bearer ${forgedToken}`)
      .set("Accept", ACCEPT)
      .send({ jsonrpc: "2.0", id: 22, method: "tools/list", params: {} })
      .expect(401);
    expect(res.body.error).toBe("invalid_token");
    expect(res.headers["www-authenticate"]).toBe('Bearer error="invalid_token"');
  });
});
