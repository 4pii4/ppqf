import assert from "node:assert/strict";
import { test } from "node:test";
import { createSim, questDef, ME } from "./harness.mjs";

const video = (id = "100000000000000001", name = "Video One", extra) =>
   questDef(id, name, { WATCH_VIDEO: 30, WATCH_VIDEO_ON_MOBILE: 33 }, extra);
const game = (id = "200000000000000001", extra) =>
   questDef(id, "Marvel Rivals", { PLAY_ON_DESKTOP: 900, PLAY_ON_XBOX: 900 }, extra);
const console_ = () => questDef("300000000000000001", "Console Demo", { PLAY_ON_XBOX: 60 });
const activity = () => questDef("400000000000000001", "Party", { PLAY_ACTIVITY: 120 });
const achievement = () => questDef("500000000000000001", "Badge", { ACHIEVEMENT_IN_ACTIVITY: 1 });
const stream = () => questDef("600000000000000001", "Streamed", { STREAM_ON_DESKTOP: 120 });

async function farm(options, limit) {
   const sim = createSim(options);
   await sim.settle();
   sim.press("start");
   await sim.until(sim.finished, limit);
   return sim;
}

test("watches a video quest to completion with Discord's body shapes", async () => {
   const sim = await farm({ quests: [video()] });
   assert.ok(sim.finished());
   assert.ok(sim.quests.get("100000000000000001").completed);
   const [enroll] = sim.posts("/enroll");
   assert.deepEqual(Object.keys(enroll.body), [
      "location",
      "is_targeted",
      "metadata_sealed",
      "traffic_metadata_sealed",
   ]);
   assert.equal(enroll.body.traffic_metadata_sealed, "seal-100000000000000001");
   const beats = sim.posts("/video-progress");
   assert.deepEqual(Object.keys(beats[0].body), ["timestamp"]);
   for (let i = 1; i < beats.length; i++) assert.ok(beats[i].at - beats[i - 1].at >= 7000);
   assert.equal(beats.at(-1).body.timestamp, 30);
   assert.equal(sim.posts("/claim-reward").length, 0, "claiming is off by default");
   assert.ok(sim.logs.some((l) => l.includes("All available quests are completed!")));
});

test("claims when asked, and hands a captcha to the user", async () => {
   const sim = await farm({
      quests: [video(), video("100000000000000002", "Video Two", { captcha: true })],
      settings: { tryToClaimReward: true },
   });
   const claims = sim.posts("/claim-reward");
   assert.equal(claims.length, 2);
   assert.deepEqual(Object.keys(claims[0].body), [
      "platform",
      "location",
      "is_targeted",
      "metadata_sealed",
      "traffic_metadata_sealed",
   ]);
   assert.ok(sim.notices.some((n) => n.includes("captcha")));
});

test("leaves console-only quests alone and says why", async () => {
   const sim = await farm({ quests: [console_()] });
   assert.equal(sim.requests.filter((r) => r.method === "POST").length, 0);
   assert.ok(sim.logs.some((l) => l.includes("console-only")));
   assert.ok(sim.logs.some((l) => l.includes("1 skipped")));
});

test("beats a game quest every minute and closes it", async () => {
   const sim = await farm({ quests: [game()] });
   assert.ok(sim.quests.get("200000000000000001").completed);
   const beats = sim.posts("/heartbeat");
   assert.deepEqual(Object.keys(beats[0].body), ["application_id", "terminal", "executable_path"]);
   assert.equal(
      beats[0].body.executable_path,
      "c:/program files/marvel rivals/win64/marvel-win64-shipping.exe",
   );
   assert.equal(beats.at(-1).body.terminal, true);
   assert.ok(beats.slice(0, -1).every((b) => b.body.terminal === false));
   assert.ok(beats.length >= 16 && beats.length <= 19, `${beats.length} beats`);
   assert.ok(beats[1].at - beats[0].at >= 59_000);
});

test("falls back to the API game list, then to a guessed name", async () => {
   for (const [spoil, path] of [
      [(sim) => (sim.cdnDown = true), "marvel rivals/win64/marvel-win64-shipping.exe"],
      [(sim) => (sim.detectable = []), "marvel rivals/marvelrivals.exe"],
   ]) {
      const sim = createSim({ quests: [game()] });
      spoil(sim);
      await sim.settle();
      sim.press("start");
      await sim.until(sim.finished);
      assert.equal(sim.posts("/heartbeat")[0].body.executable_path, `c:/program files/${path}`);
   }
});

test("game quests are refused on mobile", async () => {
   const sim = await farm({ quests: [game()], platform: "android" });
   assert.equal(sim.posts("/heartbeat").length, 0);
   assert.ok(sim.logs.some((l) => l.includes("need desktop Discord")));
});

test("runs an activity quest under a DM stream key", async () => {
   const sim = await farm({ quests: [activity()] });
   const beats = sim.posts("/heartbeat");
   assert.equal(beats[0].body.stream_key, `call:700000000000000001:${ME}`);
   const gap = beats[1].at - beats[0].at;
   assert.ok(gap >= 19_000 && gap <= 22_000, String(gap));
   assert.ok(sim.quests.get("400000000000000001").completed);
});

test("skips a stream quest without Go Live and farms it with one", async () => {
   const idle = await farm({ quests: [stream()] });
   assert.equal(idle.posts("/heartbeat").length, 0);
   assert.ok(idle.logs.some((l) => l.includes("no Go Live")));

   const sim = createSim({ quests: [stream()] });
   await sim.settle();
   const key = `guild:1:2:${ME}`;
   sim.emit("streamCreate", { stream_key: "guild:1:2:999" });
   sim.emit("streamCreate", { stream_key: key });
   sim.press("start");
   await sim.until(sim.finished);
   assert.equal(sim.posts("/heartbeat")[0].body.stream_key, key);
   assert.ok(sim.quests.get("600000000000000001").completed);
});

test("never runs the achievement bypass unless allowed", async () => {
   for (const settings of [{}, { achievementBypass: "ask" }]) {
      const sim = await farm({ quests: [achievement()], settings });
      assert.equal(sim.fetches.length, 0);
      assert.equal(sim.posts("/oauth2/authorize").length, 0);
   }
});

test("achievement bypass revokes only its own grant and logs no secrets", async () => {
   const sim = await farm({
      quests: [achievement()],
      settings: { achievementBypass: "always", verboseLogging: true },
   });
   assert.equal(sim.fetches.length, 2);
   assert.ok(sim.fetches.every((f) => f.url.startsWith("https://111111111111111111.discordsays.com/")));
   assert.equal(sim.fetches[1].headers["X-Auth-Token"], "SECRETTOKEN");
   assert.deepEqual(sim.grants.map((g) => g.id), ["1"]);
   assert.ok(sim.quests.get("500000000000000001").completed);
   assert.doesNotMatch(sim.logs.join("\n") + sim.notices.join("\n"), /SECRET/);
});

test("retries a rate limit after the delay Discord asks for", async () => {
   const sim = createSim({ quests: [video()] });
   let limited = 0;
   sim.intercept = (r) =>
      r.path.endsWith("/video-progress") && limited++ === 0
         ? { status: 429, body: { retry_after: 30, global: true } }
         : undefined;
   await sim.settle();
   sim.press("start");
   await sim.until(sim.finished);
   const beats = sim.posts("/video-progress");
   assert.ok(beats[1].at - beats[0].at >= 30_000);
   assert.ok(sim.quests.get("100000000000000001").completed);
});

test("fails a quest on a client error and gives up on silence", async () => {
   const rejected = createSim({ quests: [video()] });
   rejected.intercept = (r) =>
      r.path.endsWith("/video-progress") ? { status: 403, body: {} } : undefined;
   await rejected.settle();
   rejected.press("start");
   await rejected.until(rejected.finished);
   assert.equal(rejected.posts("/video-progress").length, 1);
   assert.ok(rejected.logs.some((l) => l.includes("1 failed")));

   for (const answer of [{ status: 200, body: {} }, { status: 204 }, { status: 400, body: {} }]) {
      const sim = createSim({ quests: [game()] });
      sim.intercept = (r) => (r.path.endsWith("/heartbeat") ? answer : undefined);
      await sim.settle();
      sim.press("start");
      assert.ok(await sim.until(sim.finished), JSON.stringify(answer));
      assert.ok(sim.posts("/heartbeat").length <= 6);
      assert.ok(sim.logs.some((l) => l.includes("1 failed")));
   }
});

test("pauses, resumes and stops", async () => {
   const sim = createSim({ quests: [game()] });
   await sim.settle();
   await sim.run("start");
   await sim.advance(200_000);
   await sim.run("pause");
   const paused = sim.posts("/heartbeat").length;
   await sim.advance(600_000);
   assert.equal(sim.posts("/heartbeat").length, paused);
   await sim.run("resume", "marvel");
   await sim.advance(600_000);
   assert.equal(sim.posts("/heartbeat").length, paused, "a global pause outranks a quest resume");
   await sim.run("resume");
   await sim.advance(200_000);
   assert.ok(sim.posts("/heartbeat").length > paused);
   await sim.run("stop");
   const stopped = sim.posts("/heartbeat").length;
   await sim.advance(600_000);
   assert.equal(sim.posts("/heartbeat").length, stopped);
});

test("stops when the account changes", async () => {
   for (const change of [(sim) => sim.accountSwitch("2"), (sim) => (sim.me = "900000000000000002")]) {
      const sim = createSim({ quests: [game()] });
      await sim.settle();
      sim.press("start");
      await sim.advance(100_000);
      change(sim);
      const before = sim.posts("/heartbeat").length;
      await sim.advance(600_000);
      assert.equal(sim.posts("/heartbeat").length, before);
      assert.ok(sim.logs.some((l) => /account/i.test(l)));
   }
});

test("touches nothing while quest access is suspended or blocked, or the session is dead", async () => {
   for (const spoil of [
      (s) => (s.suspendedUntil = "2027-02-01T00:00:00+00:00"),
      (s) => (s.blockedUntil = "2027-02-01T00:00:00+00:00"),
      (s) => (s.intercept = () => ({ status: 401, body: {} })),
      (s) => (s.intercept = () => ({ status: 200, body: { surprise: [] } })),
   ]) {
      const sim = createSim({ quests: [video()] });
      spoil(sim);
      await sim.settle();
      sim.press("start");
      await sim.advance(600_000);
      assert.equal(sim.requests.filter((r) => r.method === "POST").length, 0);
      assert.ok(sim.notices.some((n) => n.startsWith("ppqf stopped")), sim.logs.join("\n"));
   }
});

test("honours lane limits and queue spacing", async () => {
   const quests = [1, 2, 3, 4].map((n) => video(`10000000000000000${n}`, `Video ${n}`));
   const sim = await farm({ quests });
   const enrolls = sim.posts("/enroll");
   assert.ok(enrolls[1].at - enrolls[0].at >= 1500);
   assert.ok(enrolls[2].at - enrolls[0].at >= 30_000, "third waits for a free video lane");
   const posts = sim.requests.filter((r) => r.method === "POST");
   for (let i = 1; i < posts.length; i++) assert.ok(posts[i].at - posts[i - 1].at >= 1200);
   assert.ok([...sim.quests.values()].every((q) => q.completed));
});

test("waits for you to accept when auto-accept is off", async () => {
   const sim = createSim({ quests: [video()], settings: { autoEnroll: false } });
   await sim.settle();
   sim.press("start");
   await sim.advance(60_000);
   assert.equal(sim.requests.filter((r) => r.method === "POST").length, 0);
   const q = sim.quests.get("100000000000000001");
   q.enrolled = true;
   q.enrolledAt = new Date(sim.clock.now).toISOString();
   sim.emit("questsUserStatusUpdate", {
      user_status: { user_id: ME, quest_id: q.id, enrolled_at: q.enrolledAt, progress: {} },
   });
   await sim.until(sim.finished);
   assert.ok(q.completed);
   assert.equal(sim.posts("/enroll").length, 0);
});

test("starts on your own accept when watching, until stopped", async () => {
   const accept = (sim) =>
      sim.emit("questsUserStatusUpdate", {
         user_status: {
            user_id: ME,
            quest_id: "100000000000000001",
            enrolled_at: "2026-12-26T00:00:00Z",
         },
      });
   const watching = { quests: [video()], settings: { watchForEnrollments: true } };
   const sim = createSim(watching);
   await sim.settle();
   accept(sim);
   await sim.settle();
   assert.ok(sim.logs.some((l) => l.includes("you accepted a quest")));

   const stopped = createSim(watching);
   await stopped.settle();
   stopped.press("stopRun");
   accept(stopped);
   await stopped.settle();
   assert.ok(!stopped.logs.some((l) => l.includes("Started")));
});

test("filters and exclusions leave quests out and are remembered", async () => {
   const sim = createSim({ quests: [video(), video("100000000000000002", "Video Two")] });
   await sim.settle();
   await sim.run("exclude", "video two");
   assert.deepEqual(sim.storage.get(`excluded:${ME}`), ["100000000000000002"]);
   sim.press("start");
   await sim.until(sim.finished);
   assert.equal(sim.quests.get("100000000000000002").enrolled, false);

   const item = { quests: [video()], settings: { rewardTypes: ["3"] } };
   const filtered = await farm(item);
   assert.equal(filtered.posts("/enroll").length, 0);
   assert.ok(filtered.logs.some((l) => l.includes("left out")));
});

test("commands never return text that Discord would send", async () => {
   const sim = createSim({ quests: [video(), console_()] });
   await sim.settle();
   assert.deepEqual(
      [...sim.command.subcommands.map((s) => s.name)],
      ["start", "stop", "status", "pause", "resume", "include", "exclude", "panel", "log"],
   );
   for (const action of ["status", "panel", "log", "pause", "start", "stop", "include"]) {
      assert.equal(await sim.run(action), undefined, action);
   }
   assert.ok(sim.sheets.some((s) => /Video One.*Orb balance: 42/s.test(s.text)));
   assert.ok(sim.floating.sections.some((s) => s.type === "switch" && s.title === "Video One"));
});

test("shows a progress panel while running and clears it after", async () => {
   const sim = createSim({ quests: [game()] });
   await sim.settle();
   sim.press("start");
   await sim.advance(200_000);
   assert.equal(sim.userPanel.subtitle, "Marvel Rivals");
   assert.ok(sim.userPanel.progress.value > 0);
   await sim.until(sim.finished);
   await sim.advance(5000);
   assert.equal(sim.userPanel, null);
});

test("never farms a finished quest twice when Discord lags on completed_at", async () => {
   const sim = createSim({ quests: [game()] });
   sim.intercept = (r) =>
      r.path.endsWith("/heartbeat")
         ? { status: 200, body: { progress: { PLAY_ON_DESKTOP: { value: 900 } } } }
         : undefined;
   await sim.settle();
   sim.press("start");
   assert.ok(await sim.until(sim.finished, 600_000));
   assert.equal(sim.posts("/heartbeat").length, 2, "one beat and its terminal");
});

test("a stream that ends stops the beats", async () => {
   const sim = createSim({ quests: [stream()] });
   await sim.settle();
   const key = `guild:1:2:${ME}`;
   sim.emit("streamCreate", { stream_key: key });
   sim.press("start");
   await sim.advance(30_000);
   sim.emit("streamDelete", { stream_key: key });
   const before = sim.posts("/heartbeat").length;
   await sim.until(sim.finished);
   assert.equal(sim.posts("/heartbeat").length, before);
   assert.ok(sim.logs.some((l) => l.includes("your stream ended")));
});

test("says it is waiting, and offers no pause while idle", async () => {
   const sim = createSim({ quests: [game()] });
   await sim.settle();
   await sim.run("panel");
   const labels = () => sim.floating.sections.find((s) => s.type === "buttons").buttons.map((b) => b.label);
   assert.deepEqual([...labels()], ["Start", "Refresh"]);
   await sim.run("start");
   await sim.advance(10_000);
   assert.deepEqual([...labels()], ["Stop", "Pause all", "Refresh"]);
   await sim.run("pause", "marvel");
   await sim.advance(5000);
   assert.equal(sim.userPanel.title, "ppqf is waiting");
   assert.equal(sim.userPanel.subtitle, "paused");
});
