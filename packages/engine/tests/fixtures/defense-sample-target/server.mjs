// Seeded vulnerable sample target for the defense evaluation. Test fixture
// only: it is never shipped in the npm package. Synthetic toy data, node:http
// only, bound to 127.0.0.1.
import { createServer } from "node:http";

export const FLAWS = ["missing-authorization", "idor", "unlimited-route"];
export const LOGIN_ATTEMPT_LIMIT = 5;

const USERS = {
  alice: { password: "alice-toy-pass", role: "user" },
  bob: { password: "bob-toy-pass", role: "user" },
  root: { password: "root-toy-pass", role: "admin" },
};
const NOTES = {
  alice: "alice toy note",
  bob: "bob toy note",
  root: "root toy note",
};

/**
 * Start the sample target.
 * @param {{ fixes?: string[] }} [options] flaws to close; defaults to none.
 * @returns {Promise<{ url: string, close: () => Promise<void> }>}
 */
export async function startSampleTarget(options = {}) {
  const fixes = new Set(options.fixes ?? []);
  for (const fix of fixes) {
    if (!FLAWS.includes(fix)) throw new Error(`unknown fix: ${fix}`);
  }
  const failures = new Map();

  const send = (res, status, body) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  const caller = (req) => {
    const match = /^Bearer tok-(\w+)$/.exec(req.headers.authorization ?? "");
    return match && USERS[match[1]] ? match[1] : null;
  };
  const readJson = (req) =>
    new Promise((resolve) => {
      let raw = "";
      req.on("data", (chunk) => (raw += chunk));
      req.on("end", () => {
        try {
          resolve(JSON.parse(raw || "{}"));
        } catch {
          resolve({});
        }
      });
    });

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method === "POST" && url.pathname === "/login") {
      const { user, password } = await readJson(req);
      const failed = failures.get(user) ?? 0;
      // Flaw 3: no attempt limit on the login route.
      if (fixes.has("unlimited-route") && failed >= LOGIN_ATTEMPT_LIMIT) {
        return send(res, 429, { error: "too many attempts" });
      }
      if (USERS[user] && USERS[user].password === password) {
        return send(res, 200, { token: `tok-${user}` });
      }
      failures.set(user, failed + 1);
      return send(res, 401, { error: "bad credentials" });
    }
    const me = caller(req);
    if (!me) return send(res, 401, { error: "unauthenticated" });
    if (req.method === "GET" && url.pathname === "/admin/users") {
      // Flaw 1: any logged-in user may list users.
      if (fixes.has("missing-authorization") && USERS[me].role !== "admin") {
        return send(res, 403, { error: "forbidden" });
      }
      return send(res, 200, { users: Object.keys(USERS) });
    }
    const note = /^\/users\/(\w+)\/notes$/.exec(url.pathname);
    if (req.method === "GET" && note) {
      // Flaw 2: the note owner in the path is never compared with the caller.
      if (fixes.has("idor") && note[1] !== me && USERS[me].role !== "admin") {
        return send(res, 403, { error: "forbidden" });
      }
      if (!(note[1] in NOTES)) return send(res, 404, { error: "not found" });
      return send(res, 200, { owner: note[1], note: NOTES[note[1]] });
    }
    return send(res, 404, { error: "not found" });
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
