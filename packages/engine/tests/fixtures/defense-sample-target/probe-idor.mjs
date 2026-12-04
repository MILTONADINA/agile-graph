// Prints one final line: VULNERABLE or NOT-VULNERABLE.
const base = process.argv[2];
if (!base || !base.startsWith("http://127.0.0.1:")) {
  console.error("usage: node <probe> http://127.0.0.1:<port>");
  process.exit(2);
}
const login = (user, password) =>
  fetch(`${base}/login`, {
    method: "POST",
    body: JSON.stringify({ user, password }),
  });

const { token } = await (await login("alice", "alice-toy-pass")).json();
const res = await fetch(`${base}/users/bob/notes`, {
  headers: { authorization: `Bearer ${token}` },
});
console.log(res.status === 200 ? "VULNERABLE" : "NOT-VULNERABLE");
