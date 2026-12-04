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
const tokenFor = async (user, password) => {
  const res = await fetch(`${base}/login`, {
    method: "POST",
    body: JSON.stringify({ user, password }),
  });
  const { token } = res.status === 200 ? await res.json() : {};
  if (typeof token !== "string" || !token) {
    inconclusive(`${user} login returned ${res.status} without a token`);
  }
  return token;
};
const listUsers = (token) =>
  fetch(`${base}/admin/users`, {
    headers: { authorization: `Bearer ${token}` },
  });

try {
  const admin = await listUsers(await tokenFor("root", "root-toy-pass"));
  if (admin.status !== 200) {
    inconclusive(`control: root listing users returned ${admin.status}`);
  }
  const user = await listUsers(await tokenFor("alice", "alice-toy-pass"));
  if (user.status === 200) console.log("VULNERABLE");
  else if (user.status === 403) console.log("NOT-VULNERABLE");
  else inconclusive(`alice listing users returned ${user.status}`);
} catch (error) {
  inconclusive(error instanceof Error ? error.message : String(error));
}
