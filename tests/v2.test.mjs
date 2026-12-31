import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import path from "node:path";

import { DEFAULT_TEXT } from "../dist/constants.js";
import { setupV2, V2_COMPACTION_ENDED } from "../dist/v2.js";

function waitFor(predicate, timeoutMs = 1000) {
  const started = Date.now();
  return (async () => {
    while (Date.now() - started < timeoutMs) {
      if (predicate()) return;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error("timed out waiting for condition");
  })();
}

function waitForAbort(signal) {
  if (!signal || signal.aborted) return Promise.resolve();
  return new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
}

function eventStream(events, signal) {
  return {
    async *[Symbol.asyncIterator]() {
      for (const event of events) {
        if (signal?.aborted) return;
        yield event;
      }
      await waitForAbort(signal);
    },
  };
}

function makeContext({
  options = {},
  events = [],
  sessions = {},
  location,
  withSynthetic = true,
  withPrompt = false,
} = {}) {
  const calls = { synthetic: [], prompt: [], subscribe: [] };
  const session = {
    get: async ({ sessionID }) => sessions[sessionID] ?? { id: sessionID },
  };
  if (withSynthetic) {
    session.synthetic = async (input) => {
      calls.synthetic.push(input);
    };
  }
  if (withPrompt) {
    session.prompt = async (input) => {
      calls.prompt.push(input);
    };
  }
  const ctx = {
    options,
    ...(location ? { location: { directory: location } } : {}),
    session,
    event: {
      subscribe: (subscribeOptions) => {
        calls.subscribe.push(subscribeOptions);
        return eventStream(events, subscribeOptions.signal);
      },
    },
  };
  return { ctx, calls };
}

const compaction = (sessionID, location) => ({
  type: V2_COMPACTION_ENDED,
  ...(location ? { location: { directory: location } } : {}),
  data: { sessionID },
});

test("subscribes to compaction.ended and injects a synthetic reminder", async () => {
  const { ctx, calls } = makeContext({ events: [compaction("s1")] });
  const cleanup = await setupV2(ctx);
  try {
    await waitFor(() => calls.synthetic.length === 1);
    assert.deepEqual(calls.subscribe[0].types, [V2_COMPACTION_ENDED]);
    assert.equal(calls.synthetic[0].sessionID, "s1");
    assert.equal(calls.synthetic[0].text, DEFAULT_TEXT);
    assert.equal(calls.synthetic[0].description, "opencode-compact-resume");
  } finally {
    cleanup();
  }
  assert.equal(calls.subscribe[0].signal.aborted, true);
});

test("options customize the injected text", async () => {
  const { ctx, calls } = makeContext({
    options: { text: "keep going" },
    events: [compaction("s1")],
  });
  const cleanup = await setupV2(ctx);
  try {
    await waitFor(() => calls.synthetic.length === 1);
    assert.equal(calls.synthetic[0].text, "keep going");
  } finally {
    cleanup();
  }
});

test("unrelated events are ignored", async () => {
  const { ctx, calls } = makeContext({
    options: {},
    events: [
      { type: "session.idle", data: { sessionID: "s1" } },
      compaction("s1"),
      { type: "session.status", data: { sessionID: "s1" } },
    ],
  });
  const cleanup = await setupV2(ctx);
  try {
    await waitFor(() => calls.synthetic.length === 1);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(calls.synthetic.length, 1);
  } finally {
    cleanup();
  }
});

test("every compaction event injects once", async () => {
  const { ctx, calls } = makeContext({ events: [compaction("s1"), compaction("s1")] });
  const cleanup = await setupV2(ctx);
  try {
    await waitFor(() => calls.synthetic.length === 2);
    assert.equal(calls.synthetic.length, 2);
  } finally {
    cleanup();
  }
});

test("child sessions are skipped", async () => {
  const { ctx, calls } = makeContext({
    options: {},
    sessions: { child: { id: "child", parentID: "parent" } },
    events: [compaction("child"), compaction("s1")],
  });
  const cleanup = await setupV2(ctx);
  try {
    await waitFor(() => calls.synthetic.length === 1);
    assert.equal(calls.synthetic[0].sessionID, "s1");
  } finally {
    cleanup();
  }
});

test("falls back to session.prompt when synthetic is unavailable", async () => {
  const { ctx, calls } = makeContext({
    options: {},
    withSynthetic: false,
    withPrompt: true,
    events: [compaction("s1")],
  });
  const cleanup = await setupV2(ctx);
  try {
    await waitFor(() => calls.prompt.length === 1);
    assert.equal(calls.prompt[0].sessionID, "s1");
    assert.equal(calls.prompt[0].text, DEFAULT_TEXT);
  } finally {
    cleanup();
  }
});

test("disabled plugin does not subscribe", async () => {
  const { ctx, calls } = makeContext({ options: { enabled: false } });
  const cleanup = await setupV2(ctx);
  cleanup();
  assert.equal(calls.subscribe.length, 0);
});

test("context without event.subscribe stays inert with one warning", async () => {
  const errors = [];
  const original = console.error;
  console.error = (...args) => {
    errors.push(args.join(" "));
  };
  try {
    const cleanup = await setupV2({ session: { synthetic: async () => ({}) } });
    cleanup();
  } finally {
    console.error = original;
  }
  assert.equal(errors.filter((line) => line.includes("no event.subscribe")).length, 1);
  const payload = JSON.parse(errors.join("\n").slice(errors.join("\n").indexOf("{")));
  assert.deepEqual(payload.keys, ["session"]);
  assert.equal(payload.session, "object");
  assert.equal(payload.event, "undefined");
  assert.equal(payload.subscribe, "undefined");
});

test("non-v2 context without a session domain stays silent", async () => {
  const logs = [];
  const original = console.error;
  const originalLog = console.log;
  console.error = (...args) => logs.push(args.join(" "));
  console.log = (...args) => logs.push(args.join(" "));
  try {
    for (const ctx of [{}, undefined]) {
      const cleanup = await setupV2(ctx);
      cleanup();
    }
  } finally {
    console.error = original;
    console.log = originalLog;
  }
  assert.deepEqual(logs, []);
});

test("only the matching location instance handles a broadcast compaction event", async () => {
  const directories = ["/repo/alpha", "/repo/beta", "/repo/gamma", "/repo/delta", "/repo/epsilon"];
  const event = compaction("s1", "/repo/alpha");
  const instances = directories.map((directory) =>
    makeContext({ location: directory, events: [event] }),
  );
  const cleanups = [];
  for (const { ctx } of instances) cleanups.push(await setupV2(ctx));
  try {
    await waitFor(() => instances[0].calls.synthetic.length === 1);
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(instances[0].calls.synthetic.length, 1);
    for (const instance of instances.slice(1)) {
      assert.equal(instance.calls.synthetic.length, 0);
    }
  } finally {
    for (const cleanup of cleanups) cleanup();
  }
});

test("location comparison normalizes paths and resolves symlinks", async () => {
  const base = mkdtempSync(path.join(process.cwd(), "tests", ".tmp-location-"));
  const real = path.join(base, "real");
  const link = path.join(base, "link");
  try {
    mkdirSync(real);
    symlinkSync(real, link);
    const nonCanonical = path.join(real, "..", "real");
    const relInstance = makeContext({
      location: link,
      events: [compaction("s1", `${nonCanonical}/`)],
    });
    const cleanup = await setupV2(relInstance.ctx);
    try {
      await waitFor(() => relInstance.calls.synthetic.length === 1);
      assert.equal(relInstance.calls.synthetic.length, 1);
    } finally {
      cleanup();
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("missing location metadata on either side keeps permissive compatibility", async () => {
  const instanceKnown = makeContext({ location: "/repo/alpha", events: [compaction("s1")] });
  const eventKnown = makeContext({ events: [compaction("s1", "/repo/alpha")] });
  const c1 = await setupV2(instanceKnown.ctx);
  const c2 = await setupV2(eventKnown.ctx);
  try {
    await waitFor(
      () => instanceKnown.calls.synthetic.length === 1 && eventKnown.calls.synthetic.length === 1,
    );
    assert.equal(instanceKnown.calls.synthetic.length, 1);
    assert.equal(eventKnown.calls.synthetic.length, 1);
  } finally {
    c1();
    c2();
  }
});

test("context without send transports stays inert and never subscribes", async () => {
  const errors = [];
  const subscribes = [];
  const original = console.error;
  console.error = (...args) => {
    errors.push(args.join(" "));
  };
  try {
    const cleanup = await setupV2({
      session: {},
      event: {
        subscribe: (options) => {
          subscribes.push(options);
          return {
            [Symbol.asyncIterator]() {
              return { next: async () => ({ done: true, value: undefined }) };
            },
          };
        },
      },
    });
    cleanup();
  } finally {
    console.error = original;
  }
  assert.equal(subscribes.length, 0);
  assert.match(errors.join("\n"), /neither session\.synthetic\(\) nor session\.prompt\(\)/);
});
