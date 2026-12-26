// A fake Sunbird `phoenix` object, a fake Discord quest backend and a virtual
// clock, so ppqf.js can run its long quests in milliseconds under Node.
import { readFileSync } from "node:fs";
import vm from "node:vm";

const SOURCE = readFileSync(new URL("../ppqf.js", import.meta.url), "utf8");
export const ME = "900000000000000001";
const T0 = Date.parse("2026-12-26T00:00:00Z");

export const questDef = (id, name, tasks, extra = {}) => ({
   id,
   name,
   tasks,
   rewards: [{ type: 4, orb_quantity: 200, premium_orb_quantity: 240, messages: { name: "Orbs" } }],
   enrolled: false,
   completed: false,
   claimed: false,
   progress: {},
   ...extra,
});

export function createSim(options = {}) {
   const clock = { now: T0 };
   const timers = [];
   const sim = {
      clock,
      me: ME,
      quests: new Map((options.quests || []).map((q) => [q.id, structuredClone(q)])),
      requests: [],
      fetches: [],
      logs: [],
      notices: [],
      replies: [],
      sheets: [],
      choices: [],
      gateway: {},
      storage: new Map(),
      grants: [{ id: "1", application: { id: "555555555555555555" } }],
      blockedUntil: null,
      suspendedUntil: null,
      /** (request) => {status, body} | undefined, to inject failures. */
      intercept: null,
      chooseAnswer: -1,
      cdnDown: false,
      detectable: [
         {
            id: "111111111111111111",
            name: "Marvel Rivals",
            executables: [
               { os: "win32", name: "win64/marvel-win64-test.exe" },
               { os: "win32", name: "marvelrivals/marvelrivals_launcher.exe" },
               { os: "win32", name: "win64/marvel-win64-shipping.exe" },
            ],
         },
      ],
      command: null,
      settingsSchema: null,
      values: { ...options.settings },
      unload: null,
      accountSwitch: null,
   };

   const iso = () => new Date(clock.now).toISOString();
   const userStatus = (q) => ({
      user_id: sim.me,
      quest_id: q.id,
      enrolled_at: q.enrolled ? q.enrolledAt || iso() : null,
      completed_at: q.completed ? iso() : null,
      claimed_at: q.claimed ? iso() : null,
      progress: structuredClone(q.progress),
   });
   const raw = (q) => ({
      id: q.id,
      preview: false,
      traffic_metadata_sealed: `seal-${q.id}`,
      user_status: q.enrolled || q.completed ? userStatus(q) : null,
      config: {
         application: { id: q.appId || "111111111111111111", name: q.name },
         messages: { quest_name: q.name, game_title: q.name },
         starts_at: "2026-01-01T00:00:00+00:00",
         expires_at: q.expiresAt || "2027-06-01T00:00:00+00:00",
         rewards_config: { rewards: q.rewards },
         task_config_v2: {
            tasks: Object.fromEntries(
               Object.entries(q.tasks).map(([key, target]) => [key, { type: key, target }]),
            ),
         },
      },
   });

   const set = (q, key, value) => {
      q.progress[key] = { value };
      if (value >= q.tasks[key]) q.completed = true;
   };

   function discord(method, path, body) {
      let m;
      if (method === "GET" && path === "/quests/@me") {
         return {
            status: 200,
            body: {
               quests: [...sim.quests.values()].map(raw),
               excluded_quests: [],
               quest_enrollment_blocked_until: sim.blockedUntil,
               quest_access_suspended_until: sim.suspendedUntil,
            },
         };
      }
      if ((m = /^\/quests\/(\d+)\/enroll$/.exec(path))) {
         const q = sim.quests.get(m[1]);
         q.enrolled = true;
         q.enrolledAt = iso();
         return { status: 200, body: userStatus(q) };
      }
      if ((m = /^\/quests\/(\d+)\/video-progress$/.exec(path))) {
         const q = sim.quests.get(m[1]);
         const key = Object.keys(q.tasks).find((k) => k === "WATCH_VIDEO") || Object.keys(q.tasks)[0];
         const elapsed = (clock.now - Date.parse(q.enrolledAt)) / 1000;
         if (body.timestamp > elapsed + 10) return { status: 400, body: { message: "too fast" } };
         set(q, key, Math.min(q.tasks[key], body.timestamp));
         return { status: 200, body: userStatus(q) };
      }
      if ((m = /^\/quests\/(\d+)\/heartbeat$/.exec(path))) {
         const q = sim.quests.get(m[1]);
         const key = Object.keys(q.tasks)[0];
         if (key === "ACHIEVEMENT_IN_ACTIVITY") return { status: 400, body: { message: "nope" } };
         const before = q.progress[key]?.value || 0;
         const gained = q.lastBeat ? Math.min(60, Math.round((clock.now - q.lastBeat) / 1000)) : 0;
         q.lastBeat = body.terminal ? 0 : clock.now;
         set(q, key, Math.min(q.tasks[key], before + gained));
         return { status: 200, body: userStatus(q) };
      }
      if ((m = /^\/quests\/(\d+)\/claim-reward$/.exec(path))) {
         const q = sim.quests.get(m[1]);
         if (q.captcha) return { status: 400, body: { captcha_key: ["x"] } };
         q.claimed = true;
         return { status: 200, body: userStatus(q) };
      }
      if (path.startsWith("/applications/public")) {
         // Like the real endpoint today: no executables.
         return { status: 200, body: [{ name: "Marvel Rivals", linked_games: [{ id: "222" }] }] };
      }
      if (path === "/games/detectable") return { status: 200, body: sim.detectable };
      if (method === "GET" && path === "/oauth2/tokens") {
         return { status: 200, body: structuredClone(sim.grants) };
      }
      if (path.startsWith("/oauth2/authorize")) {
         const appId = /client_id=(\d+)/.exec(path)[1];
         sim.grants.push({ id: "2", application: { id: appId } });
         return { status: 200, body: { location: "https://x.invalid/cb?code=SECRETCODE" } };
      }
      if (/proxy-tickets$/.test(path)) return { status: 200, body: { ticket: "SECRETTICKET" } };
      if ((m = /^\/oauth2\/tokens\/(\d+)$/.exec(path)) && method === "DELETE") {
         sim.grants = sim.grants.filter((g) => g.id !== m[1]);
         return { status: 204 };
      }
      if (path === "/users/@me/virtual-currency/balance") return { status: 200, body: { balance: 42 } };
      if (path === "/users/@me/channels") return { status: 200, body: [] };
      return { status: 404, body: { message: "Unknown" } };
   }

   const response = ({ status, body }) => ({
      status,
      ok: status >= 200 && status < 300,
      text: () => (body === undefined ? "" : JSON.stringify(body)),
      json: () => {
         if (body === undefined) throw new SyntaxError("empty");
         return structuredClone(body);
      },
   });

   const sleep = (ms) =>
      new Promise((resolve) => timers.push({ at: clock.now + ms, resolve }));

   const phoenix = {
      platform: options.platform || "linux",
      sleep,
      log: Object.fromEntries(
         ["debug", "info", "warn", "error"].map((l) => [l, (m) => sim.logs.push(`${l} ${m}`)]),
      ),
      storage: {
         get: (k) => sim.storage.get(k),
         set: (k, v) => sim.storage.set(k, structuredClone(v)),
         delete: (k) => sim.storage.delete(k),
         keys: () => [...sim.storage.keys()],
      },
      settings: {
         define(schema) {
            sim.settingsSchema = schema;
            for (const [key, spec] of Object.entries(schema)) {
               if (spec.default !== undefined && !(key in sim.values)) sim.values[key] = spec.default;
            }
            return sim.values;
         },
      },
      commands: {
         register(command) {
            sim.command = command;
         },
      },
      ui: {
         toast: (t) => sim.notices.push(t),
         notify: (n) => sim.notices.push(`${n.title}: ${n.body}`),
         choose: async (o) => {
            sim.choices.push(o);
            return sim.chooseAnswer;
         },
         showSheet: async (s) => {
            sim.sheets.push(s);
            return -1;
         },
         openPage: (p) => {
            sim.page = p;
            return { close() {} };
         },
         showFloatingPanel: (p) => {
            sim.floating = p;
            return {
               update: (u) => {
                  sim.floating = { ...sim.floating, ...u };
                  return true;
               },
               close() {},
            };
         },
         addUserPanel: (panel) => {
            sim.userPanel = panel;
            const handle = () => {};
            handle.update = (next) => {
               sim.userPanel = next;
            };
            return handle;
         },
      },
      gateway: Object.fromEntries(
         ["ready", "questsUserStatusUpdate", "streamCreate", "streamDelete"].map((n) => [n, { n }]),
      ),
      on: (event, handler) => {
         (sim.gateway[event.n] ||= []).push(handler);
      },
      stores: {
         sql: async (query) =>
            query.includes("= 1 ORDER") ? [{ id: "700000000000000001", guild_id: null }] : [],
      },
      discord: {
         me: async () => ({ id: sim.me, premium_type: 0 }),
         async request(path, init) {
            const request = {
               method: init.method,
               path,
               body: init.body === undefined ? undefined : JSON.parse(JSON.stringify(init.body)),
               at: clock.now,
            };
            sim.requests.push(request);
            return response(sim.intercept?.(request) || discord(init.method, path, request.body));
         },
         onResponse: () => () => {},
      },
      async fetch(url, init) {
         if (url === "https://cdn.discordapp.com/detectables/games-v1.json") {
            return response(sim.cdnDown ? { status: 503, body: {} } : { status: 200, body: sim.detectable });
         }
         sim.fetches.push({ url, headers: init.headers, body: JSON.parse(init.body) });
         if (url.endsWith("/authorize")) return response({ status: 200, body: { token: "SECRETTOKEN" } });
         const q = sim.quests.get(JSON.parse(init.body).quest_id);
         q.completed = true;
         return response({ status: 200, body: {} });
      },
      onUnload: (fn) => {
         sim.unload = fn;
      },
      onAccountSwitch: (fn) => {
         sim.accountSwitch = fn;
      },
   };

   class VirtualDate extends Date {
      constructor(...args) {
         super(...(args.length ? args : [clock.now]));
      }
      static now() {
         return clock.now;
      }
   }

   const settle = async () => {
      for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
   };

   /** Advances virtual time until `done()` or `limit` ms have passed. */
   sim.until = async (done, limit = 3600_000) => {
      const end = clock.now + limit;
      await settle();
      while (!done()) {
         timers.sort((a, b) => a.at - b.at);
         if (!timers.length || timers[0].at > end) {
            clock.now = end;
            return false;
         }
         const timer = timers.shift();
         clock.now = Math.max(clock.now, timer.at);
         timer.resolve();
         await settle();
      }
      return true;
   };
   sim.advance = (ms) => sim.until(() => false, ms);
   sim.emit = (name, payload) => (sim.gateway[name] || []).forEach((h) => h(payload));
   sim.press = (key) => sim.settingsSchema[key].onPress();
   sim.run = async (action, quest) => {
      const returned = sim.command.execute(quest || "", {
         subcommand: [action],
         options: quest ? { quest } : {},
         reply: (t) => {
            sim.replies.push(t);
            return "reply-result";
         },
      });
      await settle();
      return returned;
   };
   sim.posts = (suffix) => sim.requests.filter((r) => r.method === "POST" && r.path.includes(suffix));
   sim.finished = () => sim.logs.some((l) => /\[System\] (All available|Nothing left)/.test(l));

   vm.runInNewContext(SOURCE, { phoenix, Date: VirtualDate }, { filename: "ppqf.js" });
   sim.settle = settle;
   return sim;
}
