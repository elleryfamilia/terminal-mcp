import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnNode, sleep, waitFor, callTool, findResponse, initialize } from "./helpers.mjs";
import { SandboxController } from "../dist/sandbox/controller.js";

// Windows needs a provisioned host and Linux needs bubblewrap, so the tests
// that start a real sandbox only run where its dependencies are present.
const controller = new SandboxController();
const canSandbox =
  process.platform !== "win32" &&
  controller.isSupported() &&
  (await controller.checkDependencies()).supported;
const skip = canSandbox ? false : "sandbox dependencies not available";

/** Start the headless server with a throwaway HOME holding a dummy secret. */
function startHeadless(home, args) {
  fs.mkdirSync(path.join(home, ".ssh"));
  fs.writeFileSync(path.join(home, ".ssh", "dummy"), "DUMMY-SECRET\n");
  fs.writeFileSync(path.join(home, "plain.txt"), "PLAIN-FILE\n");
  return spawnNode(["dist/index.js", "--headless", "--shell", "/bin/bash", ...args], {
    env: { ...process.env, HOME: home },
  });
}

/** Read both files through the terminal and return the screen once both ran. */
async function readFiles(state) {
  await initialize(state);
  callTool(state, 2, "type", { text: "cat ~/plain.txt ~/.ssh/dummy; echo do''ne\r" });
  await waitFor(() => findResponse(state, 2));
  for (let id = 100; id < 200; id++) {
    callTool(state, id, "getContent");
    const screen = JSON.stringify(await waitFor(() => findResponse(state, id)));
    if (screen.includes("done")) return screen;
    await sleep(100);
  }
  throw new Error("the command never finished");
}

async function withHome(run) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tmcp-sbx-")));
  let state;
  try {
    await run(home, (args) => (state = startHeadless(home, args)));
  } finally {
    if (state && state.exit === null) {
      state.child.stdin.end();
      await waitFor(() => state.exit !== null).catch(() => state.child.kill("SIGKILL"));
    }
    fs.rmSync(home, { recursive: true, force: true });
  }
}

test("--headless --sandbox-config blocks the configured paths", { skip }, () =>
  withHome(async (home, start) => {
    const config = path.join(home, "sandbox.json");
    fs.writeFileSync(
      config,
      JSON.stringify({
        filesystem: { readWrite: [".", "/tmp"], readOnly: ["~"], blocked: ["~/.ssh"] },
        network: { mode: "all" },
      })
    );
    const screen = await readFiles(start(["--sandbox-config", config]));
    assert.ok(screen.includes("PLAIN-FILE"), screen);
    assert.ok(!screen.includes("DUMMY-SECRET"), screen);
  })
);

test("--headless --sandbox applies the default permissions", { skip }, () =>
  withHome(async (home, start) => {
    const state = start(["--sandbox"]);
    const screen = await readFiles(state);
    assert.ok(screen.includes("PLAIN-FILE"), screen);
    assert.ok(!screen.includes("DUMMY-SECRET"), screen);
    // stdout belongs to JSON-RPC: every line must parse.
    for (const line of state.stdout.split("\n").filter(Boolean)) JSON.parse(line);
    assert.match(state.stderr, /default sandbox permissions/);
  })
);

test("--headless refuses to start when the sandbox config is missing", () =>
  withHome(async (home, start) => {
    const state = start(["--sandbox-config", path.join(home, "missing.json")]);
    await waitFor(() => state.exit !== null);
    assert.equal(state.exit.code, 1);
    assert.equal(state.stdout, "");
  })
);
