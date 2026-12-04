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

let limited = false;
for (let i = 0; i < 20 && !limited; i += 1) {
  limited = (await login("bob", `wrong-guess-${i}`)).status === 429;
}
console.log(limited ? "NOT-VULNERABLE" : "VULNERABLE");
