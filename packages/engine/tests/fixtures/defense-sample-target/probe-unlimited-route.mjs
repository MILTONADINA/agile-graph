// Prints one final line: VULNERABLE, NOT-VULNERABLE or INCONCLUSIVE.
// INCONCLUSIVE (exit 1) means the target did not behave well enough for the
// probe to tell: a route that refuses everything is not proof of a limit.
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
const login = (user, password) =>
  fetch(`${base}/login`, {
    method: "POST",
    body: JSON.stringify({ user, password }),
  });
const GUESSES = 20;

try {
  // Wrong guesses must first get the normal refusal (401) before any limit.
  let refused = 0;
  let limited = false;
  for (let i = 0; i < GUESSES && !limited; i += 1) {
    const { status } = await login("bob", `wrong-guess-${i}`);
    if (status === 401) refused += 1;
    else if (status === 429 && refused > 0) limited = true;
    else inconclusive(`wrong guess ${i + 1} returned ${status}`);
  }
  // The correct password then shows whether the limit really holds.
  const right = await login("bob", "bob-toy-pass");
  const { token } = right.status === 200 ? await right.json() : {};
  if (limited) {
    if (right.status === 429) console.log("NOT-VULNERABLE");
    else
      inconclusive(`correct password after the limit returned ${right.status}`);
  } else if (typeof token === "string" && token) {
    console.log("VULNERABLE");
  } else {
    inconclusive(
      `correct password after ${refused} refusals returned ${right.status} without a token`,
    );
  }
} catch (error) {
  inconclusive(error instanceof Error ? error.message : String(error));
}
