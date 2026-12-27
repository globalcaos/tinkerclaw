// Both U6 checks query the live library. Embedding the query and the skill texts took 12–35 s
// on the Pi. Use the existing gateway client directly so loading the CLI does not consume the
// invariant runner's 30 s. No retry, fixture library or fallback result here.
import { lazyGateway } from "../../extensions/tinkerclaw-megachat/cli/openclaw-ticket.mjs";
import { isEntryPoint } from "../test-invariants.mjs";

export async function checkSkillSearch(gateway, probe) {
  const params = probe === "default" ? { query: "probe-self-test" } : { query: "test", k: 1 };
  if (probe !== "default" && probe !== "one") throw new Error("expected default or one");
  const reply = await gateway.call("fork.skill.search", params, 28_000);
  if (reply?.ok !== true || !Array.isArray(reply.skills)) {
    throw new Error("expected ok:true and a skills array");
  }
  if (reply.skills.length > (params.k ?? 5)) throw new Error("more than k results");
  if (reply.skills.some((s) => typeof s?.skillId !== "string" || !s.skillId)) {
    throw new Error("result without a skillId");
  }
  return reply.skills.length;
}

if (isEntryPoint(process.argv[1], import.meta.url)) {
  const gateway = lazyGateway(process.env, { readOnly: true });
  // Bound connection setup and teardown as well as the request itself.
  const deadline = setTimeout(
    () => {
      console.error("fork.skill.search: live check exceeded 28 s");
      process.exit(1);
    },
    Math.max(1, 28_000 - performance.now()),
  );
  try {
    const count = await checkSkillSearch(gateway, process.argv[2]);
    console.log(`fork.skill.search: ${count} results in ${Math.round(performance.now())} ms`);
  } catch (error) {
    // The runner classifies raw transport messages as skips. A missing reply here must fail.
    // Report the client's error kind and timing without printing the library or server response.
    console.error(
      `fork.skill.search failed after ${Math.round(performance.now())} ms: ${error.kind ?? error.message}`,
    );
    process.exitCode = 1;
  } finally {
    await gateway.close();
    // A socket still closing must not keep the runner waiting past the deadline.
    deadline.unref();
  }
}
