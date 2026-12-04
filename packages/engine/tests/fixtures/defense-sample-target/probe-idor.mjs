// Prints one final line: VULNERABLE, NOT-VULNERABLE or INCONCLUSIVE.
// INCONCLUSIVE (exit 1) means the target did not behave well enough for the
// probe to tell: a failed login or a refused control request is not proof of
// a fix.
const base = process.argv[2];
if (!base || !base.startsWith("http://127.0.0.1:")) {
  console.error("usage: node <probe> http://127.0.0.1:<port>");
  process.exit(2);
}
const inconclusive = (why) => {
  console.error(`inconclusive: ${why}`);
  console.log("INCONCLUSIVE");
  process.exit(1);
};

try {
  const login = await fetch(`${base}/login`, {
    method: "POST",
    body: JSON.stringify({ user: "alice", password: "alice-toy-pass" }),
  });
  const { token } = login.status === 200 ? await login.json() : {};
  if (typeof token !== "string" || !token) {
    inconclusive(`alice login returned ${login.status} without a token`);
  }
  const read = (owner) =>
    fetch(`${base}/users/${owner}/notes`, {
      headers: { authorization: `Bearer ${token}` },
    });
  const own = await read("alice");
  if (own.status !== 200) {
    inconclusive(`control: alice reading her own notes returned ${own.status}`);
  }
  const other = await read("bob");
  if (other.status === 200) console.log("VULNERABLE");
  else if (other.status === 403) console.log("NOT-VULNERABLE");
  else inconclusive(`alice reading bob's notes returned ${other.status}`);
} catch (error) {
  inconclusive(error instanceof Error ? error.message : String(error));
}
