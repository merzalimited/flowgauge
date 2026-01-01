import { defineConfig, devices } from '@playwright/test';

// One time zone for every local and CI run, so a date-boundary result cannot pass on the
// owner's machine and fail on the UTC CI runner. London rather than UTC: it sits off UTC for
// half the year, so offset-only proofs (the bulk-migration advisory's local-day test) stay
// red-on-revert on every runner. Specs that make a zone-specific claim still set their own
// zone per test via test.use({ timezoneId }).
const TEST_TIME_ZONE = 'Europe/London';

// Node applies a runtime TZ assignment immediately, and the worker processes the runner
// spawns inherit its environment, so the Node side of every test computes under the pin.
process.env.TZ = TEST_TIME_ZONE;

export default defineConfig({
  testDir: './tests',
  // One private temporary folder per run; the run fails on a test's leftover file or process.
  globalSetup: './scripts/lib/test-run-isolation.mjs',
  timeout: 30_000,
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  // CI: 2 (absorbs residual load flakes on the metered run). Local: 0, so an
  // intentional red run and a genuine failure both report on the first attempt
  // instead of paying for a second one. A rare renderer-process freeze under
  // parallel load can time out ANY test at 30s (trace-evidenced 2026-07-18;
  // observed twice in ~30k local executions); when a local failure is a 30s
  // timeout with no page events, rerun that spec once with
  // `--trace retain-on-failure` before diagnosing it.
  // On CI a retried pass reports as "flaky" in the output — visible, never
  // silently green — and a deterministic failure still fails both attempts.
  retries: process.env.CI ? 2 : 0,
  // Four workers locally and three per CI shard bound browser concurrency on the shared
  // laptop; three because a slot's 4 CPU cap gave no gain at four workers. CI
  // distributes the complete suite across six runner jobs, or runs only the changed specs of a
  // spec-only pull request.
  workers: process.env.CI ? 3 : 4,
  // CI: 'html' (uploaded as one playwright-report-<shard> artifact per failed shard, and as
  // playwright-report-changed when the changed-tests job fails). Local: 'dot';
  // local runs are captured through agent pipes, where 'list' emits a line per test and
  // 'line' degrades to the SAME per-test lines off-TTY (measured piped: list 866 B,
  // line 865 B, dot 61 B on a 4-test spec). Nothing diagnostic is lost: dot still prints
  // every failure's full title/error/retries + the N passed/failed epilogue, and a hang
  // becomes a NAMED failure at the 30s timeout above (on CI a retried pass reads "flaky").
  reporter: process.env.CI ? 'html' : 'dot',
  use: {
    // The browser side of the pin above; every context gets it unless a spec overrides it.
    timezoneId: TEST_TIME_ZONE,
    // Local: 'off'. Tracing every first attempt costs about 30% of a traced run's time on
    // a local sample: 93 tests, 4 workers, three paired runs, about 33 seconds traced
    // against 23 untraced, on a busy laptop. That is a sampled figure; no full run was
    // timed. CI keeps 'on-first-retry', which traces a retry and costs nothing on a
    // first-attempt pass. To get a trace locally, rerun the failing test with
    // `npm test -- <spec file> --trace retain-on-failure`.
    // This gives up the rare renderer freeze described above the `retries` setting: it
    // may not repeat on a rerun, so its first-failure trace is lost, and a freeze is then
    // known only by its symptom (a 30s timeout with no page events).
    trace: process.env.CI ? 'on-first-retry' : 'off',
    screenshot: 'only-on-failure',
    // Suite-wide reduced motion: the interaction morph (upsertChart) redraws
    // canvas text across ~450ms of animation frames, which poisons fillText-spy
    // and geometry assertions with async frame draws. Reduce-motion snaps every
    // render to its end state — deterministic for CI. The morph itself is
    // covered explicitly in chart-motion.spec.ts, which opts back into motion
    // via page.emulateMedia({ reducedMotion: 'no-preference' }).
    contextOptions: { reducedMotion: 'reduce' },
  },
  projects: [
    {
      name: 'chromium',
      // Exclude the cross-engine smoke spec from the Chromium gate: it is a
      // release-only, engine-divergence check (run via `npm run test:cross-engine`),
      // not per-PR coverage — so it must NOT be able to fail the metered CI suite.
      testIgnore: /cross-engine-smoke\.spec\.ts/,
      // Instant scrolling: under a starved CPU, Chromium's animated keyboard scroll can end without moving
      // the scroller, failing keyboard-scroll checks for a reason outside the app.
      use: { ...devices['Desktop Chrome'], launchOptions: { args: ['--disable-smooth-scrolling'] } },
    },
    // Cross-engine SMOKE projects — deliberately OUTSIDE the metered CI gate.
    // `npm test` pins --project=chromium, so CI (and the day-to-day suite) never
    // touch these. They run ONLY the @smoke spec (testMatch below), via `npm run
    // test:cross-engine`, to catch engine-divergent behaviour before a release: the CSV parser
    // leans on the `new Date(s)` fallback, whose tolerance differs across V8 /
    // WebKit / Gecko, and the PAID product ships in macOS **WKWebView**, which a
    // Chromium-only CI never exercises. Requires `npx playwright install webkit
    // firefox` locally (periodic / per-release, not per-PR — see ROADMAP §2).
    {
      name: 'webkit',
      testMatch: /cross-engine-smoke\.spec\.ts/,
      use: { ...devices['Desktop Safari'] },
    },
    {
      name: 'firefox',
      testMatch: /cross-engine-smoke\.spec\.ts/,
      use: { ...devices['Desktop Firefox'] },
    },
    // Standing Firefox check of the two eject hit-target tests, tagged @firefox-hit-target: a Firefox-only
    // layout or hit-testing difference in the eject's pointer target would go unseen in the Chromium suite.
    // Run by `npm run test:firefox`, and by CI shard 1 so the required `test` check covers it. Needs
    // `npx playwright install firefox`.
    {
      name: 'firefox-hit-targets',
      testMatch: /eject-chip\.spec\.ts/,
      grep: /@firefox-hit-target/,
      use: { ...devices['Desktop Firefox'] },
    },
  ],
});
