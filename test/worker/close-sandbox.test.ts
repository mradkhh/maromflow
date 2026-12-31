import { expect, test } from "vitest";
import { closeSandbox } from "../../src/worker/sandbox.ts";

const made = "bwrap --ro-bind / / --dev /dev --unshare-pid --disable-userns -- bash -c 'x'";

test("closes the sandbox before its command", () => {
  expect(closeSandbox(made, false)).toContain("/ --unshare-ipc --dev /dev ");
  expect(closeSandbox(made, true)).toContain("/ --unshare-ipc --tmpfs /tmp/claude --dev /dev ");
});

test("is not satisfied by the text of the command", () => {
  const inCommand = "bwrap --ro-bind / / -- bash -c ' --dev /dev --disable-userns '";
  expect(() => closeSandbox(inCommand, false)).toThrow("cannot be closed");
  const oldBwrap = "bwrap --dev /dev --unshare-pid -- bash -c ' --disable-userns '";
  expect(() => closeSandbox(oldBwrap, true)).toThrow("0.8");
});
