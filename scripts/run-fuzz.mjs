/**
 * The deep run of the parity fuzz (packages/lib/test/qunit/ParityFuzz.qunit.ts) in
 * headless Chrome, against a dev server on http://localhost:8080 (or TEST_BASE_URL).
 * `npm run test:qunit` runs 8 seeds; this runs many, a block per page load.
 *
 * FUZZ_FROM (default 1), FUZZ_COUNT (default 800), FUZZ_BLOCK (default 100): the seeds to run.
 */
import { remote } from "webdriverio";

const first = Number(process.env.FUZZ_FROM || 1);
const total = Number(process.env.FUZZ_COUNT || 800);
const block = Number(process.env.FUZZ_BLOCK || 100);
if (!(
  Number.isInteger(first) &&
  first > 0 &&
  Number.isInteger(total) &&
  total > 0 &&
  Number.isInteger(block) &&
  block > 0
)) {
  console.error("FUZZ_FROM, FUZZ_COUNT, and FUZZ_BLOCK have to be positive whole numbers");
  process.exit(1);
}
const baseUrl = (process.env.TEST_BASE_URL || "http://localhost:8080").replace(/\/$/, "");
// A block takes about three minutes on a laptop
const MINUTES_PER_BLOCK = 10;

const browser = await remote({
  logLevel: "silent",
  capabilities: { browserName: "chrome", "goog:chromeOptions": { args: ["--headless"] } },
});

let failed = false;
try {
  for (let from = first; from < first + total; from += block) {
    const count = Math.min(block, first + total - from);
    await browser.url(
      `${baseUrl}/test-resources/ui5/model/signal/qunit/testsuite.qunit.html?filter=random%20operations&fuzzFrom=${from}&fuzzCount=${count}`,
    );
    let state;
    for (let i = 0; i < MINUTES_PER_BLOCK * 30; i++) {
      state = await browser.execute(() => ({
        result: document.getElementById("qunit-testresult")?.textContent ?? "",
        fails: [...document.querySelectorAll("#qunit-tests > li.fail")].map(
          (test) =>
            `${test.querySelector(".test-name")?.textContent}\n${
              (
                test.querySelector(".test-actual pre") ??
                test.querySelector("li.fail .test-message")
              )?.textContent ?? ""
            }`,
        ),
      }));
      if (state.result.includes("completed")) break;
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
    const done = /(\d+) tests? completed.*?(\d+) failed/.exec(state.result);
    if (!done) {
      console.error(`Seeds ${from} to ${from + count - 1}: not finished. ${state.result}`);
      failed = true;
      // A page that does not load would use up the time of every block
      break;
    } else if (done[1] === "0") {
      console.error(`Seeds ${from} to ${from + count - 1}: no test ran`);
      failed = true;
    } else {
      if (done[2] !== "0") failed = true;
      console.log(`Seeds ${from} to ${from + count - 1}: ${done[1]} runs, ${done[2]} failed`);
    }
    for (const fail of state.fails) {
      console.error(fail);
      failed = true;
    }
  }
} finally {
  await browser.deleteSession();
}
process.exit(failed ? 1 : 0);
