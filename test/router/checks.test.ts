// The Router runs the checks of `doctor` before any Stage, and goes on once they pass.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, test } from "vitest";
import { TOKEN } from "../doctor/world.ts";
import { checked, MINUTES, token } from "./checked.ts";
import { removeWorlds, until, type World } from "./world.ts";

afterAll(removeWorlds);

const status = async (w: World) => (await w.cli("status")).out;

describe.concurrent("the checks at the Router's start", () => {
  test("no Job starts while one fails; it goes on by itself once repaired", async ({ expect }) => {
    const w = await checked();
    w.ticket(1);
    const router = w.start();
    await router.idle();
    expect(w.started()).toBe(0);
    expect(w.worktreeCreations()).toEqual([]);
    expect(await status(w)).toContain("No Stage starts while this is so:");
    expect((await status(w)).replace(/\s+/g, " ")).toContain("is cut off. Paste it again");
    // It does not end, checks again at each poll, and says it once.
    await router.tick(2 * MINUTES);
    await router.tick(2 * MINUTES);
    expect(router.log().split("no Stage starts while this is so")).toHaveLength(2);
    expect(router.log()).not.toContain("sk-ant-oat01");
    expect(w.started()).toBe(0);

    token(w, TOKEN);
    await router.tick(2 * MINUTES);
    await until(() => w.github.pulls.length === 1);
    expect(router.log()).toContain("the checks pass; going on");
    expect(await status(w)).not.toContain("No Stage starts");
    // Once they have passed they are not run again.
    const asked = w.github.requests.filter(({ path }) => path.endsWith("/installation")).length;
    await router.tick(2 * MINUTES);
    expect(w.github.requests.filter(({ path }) => path.endsWith("/installation"))).toHaveLength(
      asked,
    );
    await router.stop();
  });

  test("a warning stops nothing", async ({ expect }) => {
    const w = await checked();
    token(w, TOKEN);
    w.github.account.permissions.workflows = "write";
    w.ticket(1);
    const router = w.start();
    await until(() => w.github.pulls.length === 1);
    expect(router.log()).toContain("more permissions");
    await router.stop();
  });

  test.for(["watched to its end", "stopped"])(
    "a Worker of an earlier Router is %s while a check fails",
    async (end, { expect }) => {
      const w = await checked();
      token(w, TOKEN);
      const go = join(w.root, "go");
      w.script(`until [ -f '${go}' ]; do sleep 0.05; done
echo work > work.txt; git add -A; git commit -qm work
echo '{"status":"done","summary":"Did it."}' > "$RESULT"`);
      w.ticket(1);
      const first = w.start();
      await until(() => w.started() === 1);
      first.kill("SIGKILL");
      await first.exited;

      token(w, "sk-ant-oat01-short");
      // A new Job, which is not to start.
      w.ticket(2);
      const router = w.start();
      await router.poll(0);
      await until(() => router.log().includes("which an earlier run started"));
      if (end === "stopped") {
        expect((await w.cli("stop", "1")).out).toContain("#1 is on Hold.");
        expect(w.reports(1).some((report) => report.includes("Did it."))).toBe(false);
        await router.stop();
        return;
      }
      writeFileSync(go, "");
      // The Worker's result is taken, and no next Stage starts.
      await until(() => w.reports(1).some((report) => report.includes("Did it.")));
      await router.poll(2 * MINUTES);
      expect(router.log()).not.toContain("#1: Verify");
      expect(w.started()).toBe(1);
      await router.stop();
    },
  );

  test("a Router waits for Orca as before", async ({ expect }) => {
    const w = await checked();
    w.orcaClosed(true);
    w.ticket(1);
    const router = w.start();
    await router.idle();
    expect(router.log()).toContain("Orca is closed");
    expect(router.log()).not.toContain("no Stage starts");
    await router.stop();
  });
});
