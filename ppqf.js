// @description Farms Discord quests (video, game, stream, activity, achievement) on Discord Phoenix.
// @version 1.0.0
// @author pie
// @permissions gateway discord http
//
// ppqf, pie's phoenix quest farmer. A port of OrionQuests
// (https://github.com/nyxxbit/discord-quest-completer, MIT, Copyright (c) 2026 nyxxbit)
// to Sunbird's plugin API. SPDX-License-Identifier: MIT
//
// Only the documented `phoenix` API and Discord's REST API are used: no hooks,
// native code, view names or binary offsets, so it carries over between Phoenix
// builds. Everything optional is feature-detected.
//
// Automating quests breaks Discord's terms and Discord does suspend quest access
// for it. You use this at your own risk.
"use strict";

(() => {
   const SECOND = 1000;
   const MINUTE = 60 * SECOND;
   const LIMITS = {
      maxTaskMs: 25 * MINUTE,
      graceMs: 90 * SECOND,
      maxFailures: 5,
      maxRetries: 3,
      refreshMs: 5 * MINUTE,
   };
   const RETRYABLE = new Set([408, 429, 500, 502, 503, 504]);
   const CLIENT_ERRORS = new Set([400, 403, 404, 409, 410]);
   const BLACKLIST = new Set(["1412491570820812933"]);
   const CONSOLE_KEYS = new Set(["PLAY_ON_XBOX", "PLAY_ON_PLAYSTATION"]);
   const UNAUTOMATABLE = {
      ACHIEVEMENT_IN_GAME:
         "it needs the game linked to your account and an achievement earned inside the game",
   };
   // Priority when a quest offers several tasks. STREAM sits after VIDEO and GAME
   // because it cannot finish without a real Go Live and a viewer.
   const FAMILIES = [
      { type: "ACHIEVEMENT", match: (k) => k === "ACHIEVEMENT_IN_ACTIVITY" },
      { type: "ACTIVITY", match: (k) => k === "PLAY_ACTIVITY" },
      { type: "WATCH_VIDEO", match: (k) => k.includes("VIDEO"), prefer: "WATCH_VIDEO" },
      { type: "GAME", match: (k) => k.startsWith("PLAY"), prefer: "PLAY_ON_DESKTOP" },
      { type: "STREAM", match: (k) => k.startsWith("STREAM"), prefer: "STREAM_ON_DESKTOP" },
      { type: "ACTIVITY", match: (k) => k.includes("ACTIVITY") },
   ];
   const TYPE_LABEL = {
      WATCH_VIDEO: "video",
      GAME: "game",
      STREAM: "stream",
      ACTIVITY: "activity",
      ACHIEVEMENT: "achievement",
   };
   // "Quest home, desktop": where the official client says an accept or claim came from.
   const LOCATION = 11;
   const DESKTOP = ["windows", "linux", "macos"].includes(phoenix.platform);

   // ---------------------------------------------------------------- helpers

   class Cancelled extends Error {}
   /** Ends the whole run. */
   class Halt extends Error {}
   /** Ends one quest as failed. */
   class Failure extends Error {}
   /** Leaves one quest alone for the rest of the run. */
   class Skip extends Error {}
   class ApiError extends Error {
      constructor(status, body, message) {
         super(message);
         this.status = status;
         this.body = body;
      }
   }

   const rnd = (min, max) => Math.floor(Math.random() * (max - min + 1)) + min;
   const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
   const isSnowflake = (v) => /^\d{5,22}$/.test(String(v));
   const errText = (e) => String((e && e.message) || e);
   const camel = (name) => name.replace(/_([a-z0-9])/g, (_, c) => c.toUpperCase());
   /** A field by its REST name, also accepting the client's camelCase spelling. */
   const field = (object, name) => (object ? object[name] ?? object[camel(name)] : undefined);
   const time = (value) => (value ? Date.parse(value) : NaN);
   const clock = (seconds) => {
      const s = Math.max(0, Math.floor(seconds));
      return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
   };
   const percent = (cur, target) =>
      target > 0 ? Math.min(100, Math.floor((cur / target) * 100)) : 0;
   function rethrow(e) {
      if (e instanceof Cancelled || e instanceof Halt) throw e;
   }
   function deferred() {
      let resolve;
      const promise = new Promise((r) => {
         resolve = r;
      });
      return { promise, resolve };
   }
   /** Runs a UI call that an older or newer build may not have. */
   function tryUi(fn) {
      try {
         const result = fn();
         if (result && typeof result.catch === "function") result.catch(() => {});
         return result;
      } catch (e) {
         log("debug", "System", `UI call failed: ${errText(e)}`);
         return undefined;
      }
   }

   /** A cancellable scope. A child is cancelled along with its parent. */
   function createSignal(parent) {
      const gate = deferred();
      const signal = {
         reason: null,
         done: gate.promise,
         get aborted() {
            return signal.reason !== null;
         },
         abort(reason) {
            if (signal.reason !== null) return;
            signal.reason = reason;
            gate.resolve();
         },
         check() {
            if (signal.aborted) throw new Cancelled(signal.reason);
         },
         async race(promise) {
            signal.check();
            const value = await Promise.race([promise, gate.promise]);
            signal.check();
            return value;
         },
         sleep(ms) {
            return signal.race(phoenix.sleep(Math.max(0, Math.min(ms, 60 * MINUTE))));
         },
      };
      if (parent) parent.done.then(() => signal.abort(parent.reason));
      return signal;
   }

   // ---------------------------------------------------------------- logging

   const history = [];
   let settings = null;

   /** Domain-tagged log line. Never give this a token, code or header. */
   function log(level, tag, message) {
      if (level === "debug" && !(settings && settings.verboseLogging)) return;
      const line = `[${tag}] ${message}`;
      history.push(`${new Date().toISOString().slice(11, 19)} ${line}`);
      if (history.length > 200) history.shift();
      try {
         // Sunbird's console hides debug lines, so verbose ones go out as info.
         const sink = phoenix.log && ((level !== "debug" && phoenix.log[level]) || phoenix.log.info);
         if (sink) sink(line);
      } catch (e) {
         /* logging must never break the run */
      }
   }

   function announce(title, body, sticky) {
      if (settings && !settings.notifications) return;
      try {
         phoenix.ui.notify({ title, body, durationMs: sticky ? 0 : 6000 });
      } catch (e) {
         tryUi(() => phoenix.ui.toast(`${title}: ${body}`));
      }
   }

   // ---------------------------------------------------------------- settings

   const onSetting = {};
   const SCHEMA = {
      risk: {
         type: "notice",
         variant: "danger",
         title: "Use at your own risk",
         description:
            "Automating quests breaks Discord's terms. Discord has been suspending quest access and flagging accounts for it since April 2026.",
      },
      start: { type: "button", title: "Start farming", onPress: () => start("button") },
      stopRun: { type: "button", title: "Stop", onPress: () => stop("Stopped") },
      dashboard: { type: "button", title: "Open dashboard", onPress: () => openDashboard() },
      autoStart: {
         type: "switch",
         title: "Start when Discord starts",
         default: false,
      },
      autoEnroll: {
         type: "switch",
         title: "Accept quests automatically",
         description: "Off: only quests you accept yourself are farmed.",
         default: true,
      },
      watchForEnrollments: {
         type: "switch",
         title: "Start when you accept a quest",
         default: false,
         onChange: (value) => onSetting.watch(value),
      },
      orbQuestsOnly: { type: "switch", title: "Only quests that pay Orbs", default: false },
      rewardTypes: {
         type: "multiselect",
         title: "Only these reward types",
         description: "None selected means every type.",
         options: [
            { value: "1", label: "In-game item" },
            { value: "3", label: "Avatar decoration" },
            { value: "4", label: "Orbs" },
         ],
         default: [],
      },
      tryToClaimReward: {
         type: "switch",
         title: "Try to claim rewards",
         description: "Claims a finished quest. A captcha still needs you.",
         default: false,
      },
      achievementBypass: {
         type: "select",
         title: "Achievement bypass",
         description:
            "For achievement quests that reject heartbeats. Briefly authorizes the activity's app on your account, reports progress to its server, then revokes it. The riskiest feature here.",
         options: [
            { value: "off", label: "Off" },
            { value: "ask", label: "Ask each time" },
            { value: "always", label: "Always" },
         ],
         default: "off",
         onChange: () => onSetting.bypass(),
      },
      gameConcurrency: {
         type: "select",
         title: "Game, stream and activity quests at once",
         options: [{ value: "1" }, { value: "2" }, { value: "3" }],
         default: "1",
      },
      videoConcurrency: {
         type: "select",
         title: "Video quests at once",
         options: [{ value: "1" }, { value: "2" }, { value: "3" }, { value: "4" }],
         default: "2",
      },
      randomDelay: {
         type: "switch",
         title: "Random break between quests",
         description: "Waits 1 to 30 minutes after a quest before the next one in its queue.",
         default: false,
      },
      notifications: { type: "switch", title: "Notifications", default: true },
      showPanel: {
         type: "switch",
         title: "Progress panel above your account row",
         description: "Desktop only.",
         default: true,
         onChange: () => refreshUi(),
      },
      verboseLogging: { type: "switch", title: "Verbose logging", default: false },
   };

   function defineSettings() {
      const defaults = {};
      for (const key of Object.keys(SCHEMA)) {
         if (SCHEMA[key].default !== undefined) defaults[key] = SCHEMA[key].default;
      }
      // A build without one of the newer setting types still gets the basic ones.
      const basic = {};
      for (const key of Object.keys(SCHEMA)) {
         if (["switch", "select", "button"].includes(SCHEMA[key].type)) basic[key] = SCHEMA[key];
      }
      for (const schema of [SCHEMA, basic]) {
         try {
            const live = phoenix.settings.define(schema);
            return new Proxy(defaults, {
               get: (target, key) => (key in schema ? live[key] : target[key]),
            });
         } catch (e) {
            log("warn", "Startup", `Settings unavailable: ${errText(e)}`);
         }
      }
      return defaults;
   }

   const setting = (key, fallback) => {
      const value = settings[key];
      return value === undefined ? fallback : value;
   };
   const concurrency = (key, fallback, max) => {
      const n = Math.floor(Number(setting(key, fallback)));
      return n >= 1 ? Math.min(n, max) : fallback;
   };

   // ---------------------------------------------------------------- state

   const state = {
      run: null,
      userId: null,
      boosted: false,
      quests: new Map(),
      fetchedAt: 0,
      enrollBlockedUntil: NaN,
      suspendedUntil: NaN,
      streamKey: null,
      watchArmed: false,
      paused: false,
      pausedIds: new Set(),
      excluded: new Set(),
      ownEnrolls: new Set(),
      sessionApproved: new Set(),
      lastSummary: "",
   };

   function store(action) {
      try {
         return action(phoenix.storage);
      } catch (e) {
         log("warn", "System", `Storage failed: ${errText(e)}`);
         return undefined;
      }
   }

   async function currentUser() {
      try {
         return (await phoenix.discord.me()) || null;
      } catch (e) {
         return null;
      }
   }

   async function adoptUser() {
      const me = await currentUser();
      if (!me || !me.id) return null;
      const id = String(me.id);
      if (state.userId !== id) resetAccount(id);
      state.boosted = Number(field(me, "premium_type")) > 0;
      return id;
   }

   function resetAccount(id) {
      state.userId = id;
      state.quests = new Map();
      state.fetchedAt = 0;
      state.streamKey = null;
      state.enrollBlockedUntil = NaN;
      state.suspendedUntil = NaN;
      state.ownEnrolls = new Set();
      state.sessionApproved = new Set();
      const saved = id ? store((s) => s.get(`excluded:${id}`)) : null;
      state.excluded = new Set(Array.isArray(saved) ? saved : []);
   }

   // ---------------------------------------------------------------- Discord API

   async function call(method, path, body) {
      let res;
      try {
         res = await phoenix.discord.request(
            path,
            body === undefined ? { method } : { method, body },
         );
      } catch (e) {
         throw new ApiError(0, null, errText(e));
      }
      let data = null;
      try {
         data = res.json();
      } catch (e) {
         /* 204 and non-JSON error pages */
      }
      if (res.ok) return data;
      if (res.status === 401) throw new Halt("Discord rejected the session (401)");
      const detail = data && typeof data.message === "string" ? ` ${data.message}` : "";
      throw new ApiError(res.status, data, `HTTP ${res.status}${detail}`);
   }

   async function guardAccount(run) {
      const me = await currentUser();
      if (me && String(me.id) !== run.userId) throw new Halt("The signed-in account changed");
   }

   /**
    * One FIFO for every quest POST, with a human-scale gap after each, retries
    * for transient statuses and a freeze on a global rate limit.
    */
   function createQueue(run) {
      let tail = Promise.resolve();
      let frozenUntil = 0;
      return async function send(path, body, signal) {
         for (let attempt = 0; ; attempt++) {
            const turn = tail;
            const gate = deferred();
            tail = gate.promise;
            let sent = false;
            let wait = 0;
            try {
               await signal.race(turn);
               if (frozenUntil > Date.now()) await signal.sleep(frozenUntil - Date.now());
               await guardAccount(run);
               signal.check();
               sent = true;
               return await call("POST", path, body);
            } catch (e) {
               if (!(e instanceof ApiError) || !RETRYABLE.has(e.status)) throw e;
               if (attempt >= LIMITS.maxRetries) throw e;
               const retryAfter = Number(e.body && e.body.retry_after) || 2 ** attempt;
               wait = retryAfter * SECOND + rnd(200, 800);
               if (e.body && e.body.global) frozenUntil = Date.now() + wait;
               log("warn", "Network", `${e.message}, retrying in ${Math.ceil(wait / SECOND)}s`);
            } finally {
               if (sent) phoenix.sleep(rnd(1200, 1800)).then(gate.resolve, gate.resolve);
               else turn.then(gate.resolve);
            }
            await signal.sleep(wait);
         }
      };
   }

   // ---------------------------------------------------------------- quests

   function tasksOf(config) {
      for (const name of ["task_config_v2", "task_config"]) {
         const tasks = field(config, name)?.tasks;
         if (isObject(tasks) && Object.keys(tasks).length) return tasks;
      }
      return {};
   }

   function normalizeQuest(raw) {
      const config = raw.config;
      const app = config.application || {};
      const messages = config.messages || {};
      const rewards = field(config, "rewards_config")?.rewards;
      return {
         id: String(raw.id),
         name: String(field(messages, "quest_name") || app.name || raw.id).trim(),
         appName: String(app.name || field(messages, "game_title") || "game"),
         appId: app.id ? String(app.id) : "",
         startsAt: time(field(config, "starts_at")),
         expiresAt: time(field(config, "expires_at")),
         rewards: (Array.isArray(rewards) ? rewards : []).map((r) => ({
            type: Number(r.type),
            orbs: Number(field(r, "orb_quantity")) || 0,
            premiumOrbs: Number(field(r, "premium_orb_quantity")) || 0,
            name: r.messages?.name || "",
         })),
         tasks: tasksOf(config),
         status: field(raw, "user_status") || null,
         trafficSealed: field(raw, "traffic_metadata_sealed") ?? null,
      };
   }

   async function refreshQuests() {
      const data = await call("GET", "/quests/@me");
      if (!isObject(data) || !Array.isArray(data.quests)) {
         throw new Halt("Discord's quest list has an unexpected shape; ppqf needs an update");
      }
      const quests = new Map();
      for (const raw of data.quests) {
         if (raw && raw.id && isObject(raw.config)) quests.set(String(raw.id), normalizeQuest(raw));
      }
      if (data.quests.length && !quests.size) {
         throw new Halt("Discord's quest entries have an unexpected shape; ppqf needs an update");
      }
      state.quests = quests;
      state.enrollBlockedUntil = time(field(data, "quest_enrollment_blocked_until"));
      state.suspendedUntil = time(field(data, "quest_access_suspended_until"));
      state.fetchedAt = Date.now();
   }

   /** Folds a user_status from a response or a gateway event into the cache. */
   function mergeStatus(id, incoming) {
      const status = field(incoming, "user_status") || incoming;
      const quest = state.quests.get(String(id));
      if (!quest || !isObject(status)) return status;
      quest.status = {
         ...quest.status,
         ...status,
         progress: { ...quest.status?.progress, ...status.progress },
      };
      return status;
   }

   const enrolledAt = (quest) => field(quest?.status, "enrolled_at");
   const completedAt = (quest) => field(quest?.status, "completed_at");
   const claimedAt = (quest) => field(quest?.status, "claimed_at");

   function progressValue(status, ...keys) {
      for (const key of keys) {
         const value = status?.progress?.[key]?.value;
         if (value !== undefined && value !== null) return Number(value);
      }
      const seconds = field(status, "stream_progress_seconds");
      return seconds === undefined || seconds === null ? undefined : Number(seconds);
   }

   const isLive = (quest, now = Date.now()) =>
      !completedAt(quest) &&
      !BLACKLIST.has(quest.id) &&
      !(quest.expiresAt <= now) &&
      !(quest.startsAt > now);

   const liveQuests = () =>
      [...state.quests.values()]
         .filter((quest) => isLive(quest))
         .sort((a, b) => (a.expiresAt || 0) - (b.expiresAt || 0));

   function detect(quest) {
      const keys = Object.keys(quest.tasks);
      for (const family of FAMILIES) {
         const key =
            keys.find((k) => k === family.prefer) ||
            keys.find((k) => family.match(k) && !CONSOLE_KEYS.has(k) && !UNAUTOMATABLE[k]);
         if (!key) continue;
         const task = quest.tasks[key] || {};
         return {
            type: family.type,
            key,
            target: Number(task.target) || 0,
            appId: String(task.applications?.[0]?.id || quest.appId || ""),
         };
      }
      return null;
   }

   /** Why this client cannot drive a quest, or null when it can. */
   function blocker(quest, found) {
      const keys = Object.keys(quest.tasks);
      if (!keys.length) return "it lists no tasks";
      if (!found) {
         if (keys.every((k) => CONSOLE_KEYS.has(k))) return `it is console-only (${keys.join(", ")})`;
         const known = keys.find((k) => UNAUTOMATABLE[k]);
         if (known) return `${known}: ${UNAUTOMATABLE[known]}`;
         return `unsupported task type (${keys.join(", ")})`;
      }
      const spoofed = found.type === "GAME" || found.type === "STREAM";
      if (spoofed && !DESKTOP) return `${TYPE_LABEL[found.type]} quests need desktop Discord`;
      if (!(found.target > 0)) return `invalid target (${found.target})`;
      if (spoofed && !found.appId) return "it names no application";
      return null;
   }

   function orbReward(quest) {
      let total = 0;
      for (const reward of quest.rewards) {
         if (reward.orbs > 0) total += (state.boosted && reward.premiumOrbs) || reward.orbs;
      }
      return total;
   }

   function rewardText(quest) {
      const orbs = orbReward(quest);
      if (orbs) return `${orbs} Orbs`;
      return quest.rewards.map((r) => r.name).filter(Boolean).join(", ") || "reward";
   }

   /** The user's own choice to leave a quest out, or null. */
   function filterReason(quest) {
      if (state.excluded.has(quest.id)) return "excluded";
      if (setting("orbQuestsOnly", false) && !orbReward(quest)) return "no Orbs";
      const types = setting("rewardTypes", []);
      if (types.length && !quest.rewards.some((r) => types.includes(String(r.type)))) {
         return "reward type";
      }
      return null;
   }

   /** A DM or voice channel of this account to hang an activity's stream key on. */
   async function channelStreamKey(userId) {
      const key = (channel) => {
         if (!channel || !isSnowflake(channel.id)) return null;
         if (!channel.guild_id) return `call:${channel.id}:${userId}`;
         return `guild:${channel.guild_id}:${channel.id}:${userId}`;
      };
      const pick = async (type) => {
         const column = (name) => `json_extract(CAST(v AS TEXT), '$.${name}')`;
         const rows = await phoenix.stores.sql(
            `SELECT ${column("id")} AS id, ${column("guild_id")} AS guild_id FROM channels ` +
               `WHERE ${column("type")} = ${type} ` +
               `ORDER BY CAST(${column("last_message_id")} AS INTEGER) DESC LIMIT 1`,
         );
         return rows && rows[0];
      };
      try {
         const found = key(await pick(1)) || key(await pick(2));
         if (found) return found;
      } catch (e) {
         log("debug", "Task", `Cache lookup failed: ${errText(e)}`);
      }
      try {
         const channels = await call("GET", "/users/@me/channels");
         return key((Array.isArray(channels) ? channels : []).find((c) => c.type === 1));
      } catch (e) {
         rethrow(e);
         return null;
      }
   }

   // ---------------------------------------------------------------- game identity

   const sanitize = (name) =>
      String(name)
         .replace(/[^a-zA-Z0-9 ]/g, "")
         .trim()
         .replace(/\s+/g, " ");

   /** The win32 executable to report, relative to Program Files. */
   function pickExecutable(executables, cleanName) {
      const loose = (v) => v.replace(/[^a-z0-9]/gi, "").toLowerCase();
      const fallback = `${cleanName}/${cleanName.replace(/\s+/g, "")}.exe`;
      const names = (Array.isArray(executables) ? executables : [])
         .filter((x) => x?.os === "win32" && typeof x.name === "string" && x.name)
         .map((x) => x.name.replace(">", "").replace(/\\/g, "/"));
      if (!names.length) return fallback;
      // Discord's order is unstable, so rank: no test builds, no launchers, bare names first.
      const rank = (n) =>
         [
            /(^|[-_./ ])test([-_. ]|\.exe$)/i.test(n) ? "1" : "0",
            /launcher/i.test(n) ? "1" : "0",
            n.includes("/") ? "1" : "0",
            n,
         ].join("");
      const chosen = names.sort((a, b) => (rank(a) < rank(b) ? -1 : rank(a) > rank(b) ? 1 : 0))[0];
      const parts = chosen.split("/").filter(Boolean);
      const rooted = parts.length > 1 && loose(parts[0]) === loose(cleanName);
      return (rooted ? parts : [cleanName, ...parts]).join("/");
   }

   /**
    * The entry Discord's own game detection has for one of `ids`, or null.
    * `/applications/public` no longer lists executables; this list does. It is
    * several megabytes, so only the matching entry is kept.
    */
   async function detectableEntry(ids) {
      const sources = [
         () => phoenix.fetch("https://cdn.discordapp.com/detectables/games-v1.json"),
         () => phoenix.discord.request("/games/detectable", { method: "GET" }),
      ];
      for (const source of sources) {
         try {
            const res = await source();
            const list = res.ok ? res.json() : null;
            if (!Array.isArray(list)) continue;
            for (const id of ids) {
               const entry = list.find((app) => String(app.id) === id);
               if (entry) return entry;
            }
            return null;
         } catch (e) {
            log("debug", "Task", `Game list unavailable: ${errText(e)}`);
         }
      }
      return null;
   }

   async function executablePath(task) {
      let app = null;
      try {
         const list = await call("GET", `/applications/public?application_ids=${task.appId}`);
         app = Array.isArray(list) ? list[0] : null;
      } catch (e) {
         rethrow(e);
         log("debug", "Task", `No application data for ${task.name}: ${errText(e)}`);
      }
      const linked = (field(app, "linked_games") || []).map((game) => String(game.id));
      const entry = await task.signal.race(detectableEntry([task.appId, ...linked]));
      const name = sanitize(app?.name || entry?.name || task.appName) || "game";
      const executables = entry?.executables || app?.executables;
      if (!executables) log("warn", "Task", `No known executable for ${task.name}, guessing one`);
      return `c:/program files/${pickExecutable(executables, name).toLowerCase()}`;
   }

   // ---------------------------------------------------------------- task handlers

   async function enroll(run, task) {
      log("info", "Enroll", `Accepting "${task.name}"`);
      const quest = state.quests.get(task.id);
      state.ownEnrolls.add(task.id);
      let status;
      try {
         status = await run.send(
            `/quests/${task.id}/enroll`,
            {
               location: LOCATION,
               is_targeted: false,
               metadata_sealed: null,
               traffic_metadata_sealed: quest.trafficSealed,
            },
            task.signal,
         );
      } catch (e) {
         rethrow(e);
         if ([403, 404, 410].includes(e.status)) throw new Skip(`unavailable (${e.message})`);
         throw new Failure(`enrollment failed (${e.message})`);
      }
      mergeStatus(task.id, status);
      if (!enrolledAt(quest)) {
         quest.status = { ...quest.status, enrolled_at: new Date().toISOString() };
      }
      await task.signal.sleep(rnd(800, 1500));
   }

   /** Reports watched video time at the pace a player would. */
   async function watchVideo(run, task) {
      let cur = task.cur;
      let failures = 0;
      let atTarget = 0;
      for (;;) {
         const delay = rnd(7000, 9500);
         await task.signal.sleep(delay);
         cur += delay / SECOND + (Math.random() * 0.02 - 0.01);
         const timestamp = Number(Math.min(task.target, cur).toFixed(6));
         let status;
         try {
            status = mergeStatus(
               task.id,
               await run.send(`/quests/${task.id}/video-progress`, { timestamp }, task.signal),
            );
            if (!isObject(status)) throw new ApiError(0, null, "unexpected response");
         } catch (e) {
            rethrow(e);
            if (CLIENT_ERRORS.has(e.status)) throw new Failure(`client error: ${e.message}`);
            if (++failures >= LIMITS.maxFailures) throw new Failure(e.message);
            log("warn", "Task", `"${task.name}" video update failed: ${e.message}`);
            continue;
         }
         failures = 0;
         const server = progressValue(status, task.key, "WATCH_VIDEO");
         if (server > cur) cur = server;
         task.cur = Math.min(task.target, cur);
         log("debug", "Task", `"${task.name}" ${clock(task.cur)}/${clock(task.target)}`);
         if (field(status, "completed_at")) return;
         if (timestamp >= task.target && ++atTarget >= LIMITS.maxFailures) {
            throw new Failure("the full video was reported but Discord did not mark it complete");
         }
      }
   }

   /**
    * Heartbeats until the target is reached. Gives up on repeated failures, on
    * silence, and on progress that is missing or stops advancing.
    */
   async function heartbeat(run, task, beat, options) {
      const path = `/quests/${task.id}/heartbeat`;
      let failures = 0;
      let uncredited = 0;
      let stalled = 0;
      let credited = 0;
      let lastOk = Date.now();
      for (;;) {
         task.signal.check();
         if (options.check) options.check();
         let status = null;
         try {
            status = mergeStatus(task.id, await run.send(path, beat, task.signal));
            if (!isObject(status)) throw new ApiError(0, null, "unexpected response");
         } catch (e) {
            status = null;
            rethrow(e);
            if (options.rejectClientErrors && CLIENT_ERRORS.has(e.status)) {
               throw new Failure(`heartbeat rejected (${e.message})`);
            }
            failures++;
            log("warn", "Task", `"${task.name}" heartbeat failed (${failures}): ${e.message}`);
            if (credited) lastOk = Date.now();
            if (failures >= LIMITS.maxFailures || Date.now() - lastOk >= LIMITS.graceMs) {
               throw new Failure(`heartbeats keep failing (${e.message})`);
            }
         }
         if (status) {
            failures = 0;
            const value = progressValue(status, task.key, options.altKey);
            const complete = Boolean(field(status, "completed_at"));
            if (value === undefined) {
               if (!complete && ++uncredited >= LIMITS.maxFailures) {
                  throw new Failure("Discord credited no progress");
               }
            } else {
               uncredited = 0;
               credited++;
               lastOk = Date.now();
               stalled = value > task.cur ? 0 : stalled + 1;
               task.cur = Math.max(task.cur, value);
               log("debug", "Task", `"${task.name}" ${clock(task.cur)}/${clock(task.target)}`);
            }
            if (complete || task.cur >= task.target) {
               try {
                  mergeStatus(task.id, await run.send(path, { ...beat, terminal: true }, task.signal));
               } catch (e) {
                  rethrow(e);
                  log("debug", "Task", `Closing heartbeat failed: ${e.message}`);
               }
               return;
            }
            if (stalled >= options.stallLimit) throw new Failure("progress stopped advancing");
         }
         await task.signal.sleep(options.interval());
      }
   }

   const gameInterval = (task) => () =>
      Math.min(MINUTE, Math.max(1, task.target - task.cur) * SECOND + SECOND) + rnd(0, 1500);
   const activityInterval = () => rnd(19000, 22000);

   const HANDLERS = {
      WATCH_VIDEO: watchVideo,

      async GAME(run, task) {
         const beat = {
            application_id: task.appId,
            terminal: false,
            executable_path: await executablePath(task),
         };
         // No executable_fingerprint: it is a native attestation, and a made-up one would be worse.
         await heartbeat(run, task, beat, { interval: gameInterval(task), stallLimit: 6 });
      },

      async STREAM(run, task) {
         if (!state.streamKey) {
            announce(
               "ppqf: start your stream",
               `"${task.name}" needs you to Go Live with someone watching, within 90 seconds.`,
               true,
            );
            task.note = "waiting for Go Live";
            const deadline = Date.now() + LIMITS.graceMs;
            while (!state.streamKey && Date.now() < deadline) await task.signal.sleep(3 * SECOND);
            if (!state.streamKey) {
               run.awaitingStream.add(task.id);
               throw new Skip("no Go Live: stream to a voice channel with a viewer, then start ppqf again");
            }
         }
         task.note = "";
         const beat = { stream_key: state.streamKey, application_id: task.appId, terminal: false };
         await heartbeat(run, task, beat, {
            interval: gameInterval(task),
            stallLimit: 6,
            check: () => {
               if (state.streamKey === beat.stream_key) return;
               run.awaitingStream.add(task.id);
               throw new Skip("your stream ended; go live again, then start ppqf again");
            },
         });
      },

      async ACTIVITY(run, task) {
         const key = await channelStreamKey(run.userId);
         if (!key) throw new Failure("no DM or voice channel to run the activity in");
         const beat = { stream_key: key, application_id: task.appId, terminal: false };
         await heartbeat(run, task, beat, {
            interval: activityInterval,
            altKey: "PLAY_ACTIVITY",
            stallLimit: 15,
         });
      },

      async ACHIEVEMENT(run, task) {
         const key = await channelStreamKey(run.userId);
         if (key) {
            const beat = { stream_key: key, application_id: task.appId, terminal: false };
            try {
               await heartbeat(run, task, beat, {
                  interval: activityInterval,
                  altKey: "ACHIEVEMENT_IN_ACTIVITY",
                  rejectClientErrors: true,
                  stallLimit: 15,
               });
               return;
            } catch (e) {
               if (!(e instanceof Failure)) throw e;
               log("warn", "Achievement", `"${task.name}": ${e.message}`);
            }
         }
         await bypassAchievement(run, task);
      },
   };

   // ---------------------------------------------------------------- achievement bypass

   async function bypassConsent(run, task) {
      const mode = setting("achievementBypass", "off");
      if (mode === "always" || (mode === "ask" && state.sessionApproved.has(task.appId))) return true;
      if (mode !== "ask") return false;
      let picked = -1;
      try {
         const dialog = phoenix.ui.choose({
            title: "Run the achievement bypass?",
            message:
               `"${task.name}" rejected normal progress. ppqf would authorize ${task.appName} on your ` +
               "account (identify, commands, entitlements), report the achievement to its activity " +
               "server, then revoke that access. This is the riskiest thing ppqf does.",
            options: ["Don't run it", "Run once", "Always for this app"],
         });
         picked = await task.signal.race(
            Promise.race([dialog, phoenix.sleep(MINUTE).then(() => -1)]),
         );
      } catch (e) {
         rethrow(e);
         log("warn", "Bypass", `Cannot ask for consent: ${errText(e)}`);
      }
      if (picked === 2) state.sessionApproved.add(task.appId);
      return picked === 1 || picked === 2;
   }

   // phoenix.fetch cannot refuse redirects. Whatever answers here already holds
   // the code and token it is sent, so a redirect hands it nothing it lacks.
   async function discordSays(appId, step, headers, body) {
      const res = await phoenix.fetch(`https://${appId}.discordsays.com/.proxy/acf/${step}`, {
         method: "POST",
         headers: { "Content-Type": "application/json", ...headers },
         body: JSON.stringify(body),
      });
      let data = null;
      try {
         data = res.json();
      } catch (e) {
         /* reported below */
      }
      if (res.ok && data) return data;
      if (data && data.code === 50165) {
         throw new Failure("the activity is age-restricted or delisted for your account");
      }
      const why = String((data && (data.message || data.error)) || "").slice(0, 120);
      throw new Failure(`activity server ${step}: HTTP ${res.status} ${why}`.trim());
   }

   /** Removes only the authorizations this run created, and only on the same account. */
   async function revokeNewGrants(userId, appId, before) {
      const same = async () => {
         const me = await currentUser();
         return Boolean(me) && String(me.id) === userId;
      };
      const manual = "check User Settings > Authorized Apps";
      try {
         if (!(await same())) return log("warn", "Bypass", `Account changed, not revoking; ${manual}`);
         const grants = await call("GET", "/oauth2/tokens");
         for (const grant of Array.isArray(grants) ? grants : []) {
            if (String(grant.application?.id) !== appId || before.has(String(grant.id))) continue;
            if (!(await same())) return log("warn", "Bypass", `Account changed, stopping; ${manual}`);
            await call("DELETE", `/oauth2/tokens/${grant.id}`);
            log("info", "Bypass", "Revoked the temporary authorization");
         }
      } catch (e) {
         log("warn", "Bypass", `Could not revoke (${errText(e)}); ${manual}`);
      }
   }

   async function bypassAchievement(run, task) {
      if (!(await bypassConsent(run, task))) {
         run.consentSkipped.add(task.id);
         throw new Skip("the achievement bypass is off or was declined");
      }
      const appId = task.appId;
      if (!isSnowflake(appId) || !isSnowflake(task.id)) throw new Failure("malformed quest ids");
      await guardAccount(run);
      const grants = await call("GET", "/oauth2/tokens");
      if (!Array.isArray(grants)) throw new Failure("cannot list authorized apps, not authorizing");
      const before = new Set(grants.map((grant) => String(grant.id)));
      task.signal.check();
      try {
         const scope = encodeURIComponent("identify applications.commands applications.entitlements");
         const authorized = await call(
            "POST",
            `/oauth2/authorize?response_type=code&client_id=${appId}&scope=${scope}`,
            {
               permissions: "0",
               authorize: true,
               integration_type: 1,
               location_context: { guild_id: "10000", channel_id: "10000", channel_type: 10000 },
            },
         );
         const found = /[?&]code=([^&#]+)/.exec(String(authorized?.location || ""));
         if (!found) throw new Failure("Discord returned no authorization code");
         task.signal.check();
         const ticket = (await call("POST", `/applications/${appId}/proxy-tickets`, {}))?.ticket;
         if (!ticket) throw new Failure("Discord returned no proxy ticket");
         const headers = {
            "X-Auth-Token": "",
            "X-Discord-Quest-ID": task.id,
            Referer:
               `https://${appId}.discordsays.com/?instance_id=example-cl-instance&platform=desktop` +
               `&discord_proxy_ticket=${encodeURIComponent(ticket)}`,
         };
         task.signal.check();
         const session = await discordSays(appId, "authorize", headers, {
            code: decodeURIComponent(found[1]),
         });
         if (!session.token) throw new Failure("the activity server issued no session");
         task.signal.check();
         await discordSays(
            appId,
            "quest/progress",
            { ...headers, "X-Auth-Token": session.token },
            { progress: task.target, quest_id: task.id },
         );
      } finally {
         await revokeNewGrants(run.userId, appId, before);
      }
      await task.signal.sleep(rnd(3000, 5000));
      await refreshQuests();
      if (!completedAt(state.quests.get(task.id))) {
         throw new Failure("progress was sent but Discord has not marked the quest complete");
      }
      task.cur = task.target;
   }

   // ---------------------------------------------------------------- claiming

   async function claim(run, task) {
      if (!setting("tryToClaimReward", false)) return;
      const quest = state.quests.get(task.id);
      if (claimedAt(quest)) return;
      await task.signal.sleep(rnd(2500, 6000));
      try {
         await guardAccount(run);
         const status = mergeStatus(
            task.id,
            await call("POST", `/quests/${task.id}/claim-reward`, {
               platform: 0,
               location: LOCATION,
               is_targeted: false,
               metadata_sealed: null,
               traffic_metadata_sealed: quest?.trafficSealed ?? null,
            }),
         );
         if (field(status, "claimed_at")) {
            log("info", "Claim", `Claimed the reward for "${task.name}"`);
            return;
         }
         log("warn", "Claim", `"${task.name}" was not claimed; claim it in Quests`);
      } catch (e) {
         rethrow(e);
         const captcha = e.body && (e.body.captcha_key || e.body.captcha_sitekey);
         const why = captcha ? "Discord wants a captcha" : e.message;
         log("warn", "Claim", `"${task.name}": ${why}; claim it in Quests`);
         announce("ppqf: claim it yourself", `${task.name}: ${why}.`);
      }
   }

   // ---------------------------------------------------------------- scheduler

   function failQuest(run, task, reason) {
      run.skipped.set(task.id, reason);
      run.outcomes.set(task.id, "failed");
      log("error", "Task", `"${task.name}" failed: ${reason}`);
      announce("ppqf: quest failed", `${task.name}: ${reason}`);
   }

   async function execute(run, task) {
      const signal = task.signal;
      let finished = false;
      try {
         if (!enrolledAt(state.quests.get(task.id))) await enroll(run, task);
         const cap = Math.max(LIMITS.maxTaskMs, (task.target - task.cur) * SECOND + 10 * MINUTE);
         signal.sleep(cap).then(
            () => {
               if (!finished) signal.abort("timeout");
            },
            () => {},
         );
         log("info", "Task", `Running "${task.name}" (${TYPE_LABEL[task.type]})`);
         await HANDLERS[task.type](run, task);
         finished = true;
         task.cur = task.target;
         run.outcomes.set(task.id, "completed");
         const quest = state.quests.get(task.id);
         if (quest && !completedAt(quest)) {
            quest.status = { ...quest.status, completed_at: new Date().toISOString() };
         }
         log("info", "Task", `Completed "${task.name}"`);
         announce("ppqf: quest complete", `${task.name} (${quest ? rewardText(quest) : "reward"})`);
         await claim(run, task);
      } catch (e) {
         if (e instanceof Halt) stop(e.message);
         else if (e instanceof Cancelled) {
            if (signal.reason === "timeout") failQuest(run, task, "timed out");
         } else if (e instanceof Skip) {
            run.skipped.set(task.id, e.message);
            run.outcomes.set(task.id, "blocked");
            log("warn", "Task", `Skipping "${task.name}": ${e.message}`);
         } else failQuest(run, task, errText(e));
      } finally {
         finished = true;
         signal.abort("done");
      }
   }

   function startTask(run, quest, found, lane) {
      const task = {
         id: quest.id,
         name: quest.name,
         appName: quest.appName,
         lane,
         ...found,
         cur: Math.min(found.target, progressValue(quest.status, found.key) || 0),
         note: "",
         signal: createSignal(run.signal),
      };
      run.tasks.set(task.id, task);
      execute(run, task).then(() => {
         const reason = task.signal.reason;
         run.tasks.delete(task.id);
         if (reason === "paused") return;
         if (setting("randomDelay", false)) {
            run.readyAt[lane] = Date.now() + rnd(MINUTE, 30 * MINUTE);
         }
         run.stale = true;
         run.wake.resolve();
      });
   }

   /** Starts what the lanes allow and returns how many quests are still waiting. */
   function schedule(run) {
      let waiting = 0;
      const limits = {
         video: concurrency("videoConcurrency", 2, 4),
         game: concurrency("gameConcurrency", 1, 3),
      };
      for (const quest of liveQuests()) {
         if (run.tasks.has(quest.id) || run.skipped.has(quest.id)) continue;
         // Discord can lag on completed_at; never farm the same quest twice in a run.
         if (run.outcomes.get(quest.id) === "completed") continue;
         if (filterReason(quest)) {
            if (!state.excluded.has(quest.id)) run.outcomes.set(quest.id, "filtered");
            continue;
         }
         if (run.outcomes.get(quest.id) === "filtered") run.outcomes.delete(quest.id);
         const found = detect(quest);
         const why = blocker(quest, found);
         if (why) {
            run.skipped.set(quest.id, why);
            run.outcomes.set(quest.id, "blocked");
            log("warn", "Quest", `Skipping "${quest.name}": ${why}`);
            continue;
         }
         const lane = found.type === "WATCH_VIDEO" ? "video" : "game";
         const busy = [...run.tasks.values()].filter((t) => t.lane === lane).length;
         const now = Date.now();
         if (
            state.paused ||
            state.pausedIds.has(quest.id) ||
            (!enrolledAt(quest) && !setting("autoEnroll", true)) ||
            busy >= limits[lane] ||
            now < run.readyAt[lane] ||
            now < run.nextStart
         ) {
            waiting++;
            continue;
         }
         // Accounts for a stagger, so quests never start in the same instant.
         run.nextStart = now + rnd(1500, 4000);
         startTask(run, quest, found, lane);
      }
      return waiting;
   }

   function accountHold() {
      const now = Date.now();
      const until = (t) => new Date(t).toISOString().slice(0, 16).replace("T", " ");
      if (state.suspendedUntil > now) {
         return `Discord suspended your quest access until ${until(state.suspendedUntil)} UTC`;
      }
      if (state.enrollBlockedUntil > now) {
         return `Discord blocked quest enrollment until ${until(state.enrollBlockedUntil)} UTC`;
      }
      return null;
   }

   /** Waits for the login and for the app's first request, which the API needs. */
   async function connect(run) {
      let last = "not signed in yet";
      for (let attempt = 0; attempt < 60; attempt++) {
         let retryAfter = 0;
         const id = await run.signal.race(adoptUser());
         if (id) {
            run.userId = id;
            try {
               await run.signal.race(refreshQuests());
               return;
            } catch (e) {
               rethrow(e);
               if (e.status && !RETRYABLE.has(e.status)) throw new Halt(e.message);
               last = e.message;
               retryAfter = Number(e.body && e.body.retry_after) || 0;
            }
         }
         await run.signal.sleep(Math.max(5, retryAfter) * SECOND);
      }
      throw new Halt(`Could not reach the quest list: ${last}`);
   }

   function summarize(run) {
      const count = (kind) => [...run.outcomes.values()].filter((v) => v === kind).length;
      const [done, blocked, filtered, failed] = ["completed", "blocked", "filtered", "failed"].map(
         count,
      );
      if (!blocked && !filtered && !failed) return "All available quests are completed!";
      const parts = [];
      if (done) parts.push(`${done} finished`);
      if (blocked) parts.push(`${blocked} skipped (see /ppqf status or log)`);
      if (filtered) parts.push(`${filtered} left out by your filters`);
      if (failed) parts.push(`${failed} failed`);
      return `Nothing left to run: ${parts.join(", ")}.`;
   }

   async function main(run) {
      await connect(run);
      log("info", "Startup", `Ready, ${liveQuests().length} unfinished quest(s)`);
      const shared = new Map();
      for (const quest of liveQuests()) {
         const found = detect(quest);
         if (found?.type === "GAME") shared.set(found.appId, (shared.get(found.appId) || 0) + 1);
      }
      for (const n of shared.values()) {
         if (n > 1) log("info", "Quest", `${n} quests share a game and may progress together`);
      }
      for (;;) {
         run.signal.check();
         if (run.stale || Date.now() - state.fetchedAt > LIMITS.refreshMs) {
            try {
               await run.signal.race(refreshQuests());
               run.stale = false;
            } catch (e) {
               rethrow(e);
               log("warn", "Cycle", `Could not refresh quests: ${e.message}`);
               state.fetchedAt = Date.now() - LIMITS.refreshMs + MINUTE;
               run.stale = false;
            }
         }
         const hold = accountHold();
         if (hold) throw new Halt(hold);
         const waiting = schedule(run);
         if (!run.tasks.size && !waiting && !run.stale) return;
         const pause = run.tasks.size ? rnd(2500, 4500) : rnd(4000, 6000);
         await run.signal.race(Promise.race([phoenix.sleep(pause), run.wake.promise]));
         // Events that arrived before the wait have been seen by the pass above.
         run.wake = deferred();
      }
   }

   function start(source) {
      if (state.run) {
         tryUi(() => phoenix.ui.toast("ppqf is already running"));
         return false;
      }
      const signal = createSignal();
      const run = {
         signal,
         userId: null,
         tasks: new Map(),
         skipped: new Map(),
         outcomes: new Map(),
         consentSkipped: new Set(),
         awaitingStream: new Set(),
         readyAt: { video: 0, game: 0 },
         nextStart: 0,
         stale: false,
         wake: deferred(),
      };
      run.send = createQueue(run);
      state.run = run;
      state.watchArmed = setting("watchForEnrollments", false);
      log("info", "System", `Started (${source})`);
      main(run).then(
         () => finish(run, summarize(run)),
         (e) => {
            if (e instanceof Cancelled) return;
            finish(run, errText(e), true);
         },
      );
      ticker(run);
      return true;
   }

   function finish(run, message, failed) {
      if (state.run !== run) return;
      state.run = null;
      state.lastSummary = message;
      run.signal.abort("finished");
      log(failed ? "error" : "info", "System", message);
      announce(failed ? "ppqf stopped" : "ppqf finished", message, failed);
      refreshUi();
   }

   function stop(reason) {
      state.watchArmed = false;
      state.paused = false;
      state.pausedIds.clear();
      const run = state.run;
      if (!run) return false;
      state.run = null;
      state.lastSummary = reason;
      run.signal.abort(reason);
      log("info", "System", reason);
      if (reason !== "Stopped") announce("ppqf stopped", reason, true);
      refreshUi();
      return true;
   }

   // ---------------------------------------------------------------- controls

   /** A live quest by id, exact name or unique part of its name. */
   function findQuest(ref) {
      const wanted = String(ref).trim().toLowerCase();
      const live = liveQuests();
      const exact = live.find((q) => q.id === wanted || q.name.toLowerCase() === wanted);
      if (exact) return { quest: exact };
      const partial = live.filter((q) => q.name.toLowerCase().includes(wanted));
      if (partial.length === 1) return { quest: partial[0] };
      if (!partial.length) return { error: `No unfinished quest matches "${ref}".` };
      return { error: `"${ref}" is ambiguous: ${partial.map((q) => q.name).join("; ")}` };
   }

   function setPaused(paused, ref) {
      if (!state.run) return "ppqf is not running.";
      let what = "everything";
      let ids = [...state.run.tasks.keys()];
      if (ref) {
         const { quest, error } = findQuest(ref);
         if (error) return error;
         what = `"${quest.name}"`;
         ids = [quest.id];
         if (paused) state.pausedIds.add(quest.id);
         else {
            state.pausedIds.delete(quest.id);
            if (state.paused) return "Everything is paused; resume without a quest name first.";
         }
      } else {
         state.paused = paused;
         if (!paused) state.pausedIds.clear();
      }
      if (paused) {
         for (const id of ids) state.run.tasks.get(id)?.signal.abort("paused");
      }
      log("info", "System", `${paused ? "Paused" : "Resumed"} ${what}`);
      state.run.wake.resolve();
      refreshUi();
      return `${paused ? "Paused" : "Resumed"} ${what}.`;
   }

   function setIncluded(included, id) {
      if (included) state.excluded.delete(id);
      else state.excluded.add(id);
      if (state.userId) store((s) => s.set(`excluded:${state.userId}`, [...state.excluded]));
      if (state.run) {
         if (!included) state.run.tasks.get(id)?.signal.abort("excluded");
         state.run.outcomes.delete(id);
         state.run.wake.resolve();
      }
      refreshUi();
   }

   function questState(quest) {
      const run = state.run;
      const task = run?.tasks.get(quest.id);
      if (task && !task.signal.aborted) {
         return task.note || `${percent(task.cur, task.target)}% (${clock(task.cur)}/${clock(task.target)})`;
      }
      const filtered = filterReason(quest);
      if (filtered) return `left out: ${filtered}`;
      const found = detect(quest);
      const why = run?.skipped.get(quest.id) || blocker(quest, found);
      if (why) return `skipped: ${why}`;
      if (state.paused || state.pausedIds.has(quest.id)) return "paused";
      if (!enrolledAt(quest) && !setting("autoEnroll", true)) return "waiting for you to accept it";
      const done = progressValue(quest.status, found.key) || 0;
      return `${run ? "queued" : "ready"} (${percent(done, found.target)}%)`;
   }

   const questLine = (quest) => {
      const found = detect(quest);
      const kind = found ? TYPE_LABEL[found.type] : "unsupported";
      return `${quest.name} [${kind}, ${rewardText(quest)}]: ${questState(quest)}`;
   };

   const headline = () => {
      if (!state.run) return "ppqf is idle";
      if (state.paused) return "ppqf is paused";
      const active = [...state.run.tasks.values()].filter((t) => !t.signal.aborted).length;
      return active ? `ppqf is running ${active} quest(s)` : "ppqf is waiting";
   };

   async function ensureQuests() {
      await adoptUser();
      if (!state.run && Date.now() - state.fetchedAt > MINUTE) await refreshQuests();
   }

   async function statusReport() {
      const lines = [];
      try {
         await ensureQuests();
      } catch (e) {
         lines.push(`Could not load quests: ${errText(e)}`);
      }
      lines.unshift(headline());
      for (const quest of liveQuests()) lines.push(`• ${questLine(quest)}`);
      if (state.fetchedAt && !liveQuests().length) lines.push("No unfinished quests.");
      const unclaimed = [...state.quests.values()].filter((q) => completedAt(q) && !claimedAt(q));
      if (unclaimed.length) lines.push(`${unclaimed.length} completed quest(s) not claimed yet`);
      try {
         const balance = (await call("GET", "/users/@me/virtual-currency/balance"))?.balance;
         if (Number.isInteger(balance)) lines.push(`Orb balance: ${balance}`);
      } catch (e) {
         log("debug", "System", `No Orb balance: ${errText(e)}`);
      }
      if (!state.run && state.lastSummary) lines.push(`Last run: ${state.lastSummary}`);
      return lines.join("\n");
   }

   // ---------------------------------------------------------------- UI

   let userPanel = null;
   let userPanelShown = "";
   let dashboard = null;
   let dashboardShown = "";

   function panelModel() {
      const run = state.run;
      if (!run || !setting("showPanel", true)) return null;
      const tasks = [...run.tasks.values()].filter((t) => !t.signal.aborted);
      const task = tasks[0];
      const panel = {
         title: headline(),
         subtitle: task ? task.name : state.paused || state.pausedIds.size ? "paused" : "waiting",
         buttons: [
            { label: state.paused ? "Resume" : "Pause", onPress: () => setPaused(!state.paused) },
            { label: "Stop", onPress: () => stop("Stopped") },
            { label: "Open", onPress: () => openDashboard() },
         ],
      };
      if (task) {
         panel.progress = {
            value: Math.min(1, task.cur / task.target),
            start: clock(task.cur),
            end: clock(task.target),
         };
      }
      return panel;
   }

   function dashboardSections() {
      const quests = liveQuests();
      const sections = [
         { type: "text", title: headline(), text: state.lastSummary || "Quests are listed below." },
         {
            type: "buttons",
            buttons: [
               state.run
                  ? { label: "Stop", danger: true, onPress: () => stop("Stopped") }
                  : { label: "Start", primary: true, onPress: () => start("dashboard") },
               // Pausing means nothing while idle.
               ...(state.run
                  ? [
                       {
                          label: state.paused ? "Resume all" : "Pause all",
                          onPress: () => setPaused(!state.paused),
                       },
                    ]
                  : []),
               { label: "Refresh", onPress: () => openDashboard(true) },
            ],
         },
      ];
      if (!quests.length) {
         sections.push({ type: "text", text: "No unfinished quests." });
      }
      for (const quest of quests) {
         const included = !state.excluded.has(quest.id);
         if (DESKTOP) {
            sections.push({
               type: "switch",
               title: quest.name,
               description: `${rewardText(quest)}: ${questState(quest)}`,
               value: included,
               onToggle: (on) => setIncluded(on, quest.id),
            });
         } else {
            // Mobile draws only text, code and buttons.
            sections.push({ type: "text", title: quest.name, text: questState(quest) });
            sections.push({
               type: "buttons",
               buttons: [
                  {
                     label: included ? "Leave out" : "Include",
                     onPress: () => {
                        setIncluded(!included, quest.id);
                        openDashboard();
                     },
                  },
               ],
            });
         }
      }
      return sections;
   }

   function drawDashboard() {
      if (!dashboard) return;
      const sections = dashboardSections();
      const shown = JSON.stringify(sections);
      if (shown === dashboardShown) return;
      dashboardShown = shown;
      const open = tryUi(() => dashboard.update({ title: "ppqf", sections }));
      if (!open) dashboard = null;
   }

   async function openDashboard(force) {
      try {
         if (force) state.fetchedAt = 0;
         await ensureQuests();
      } catch (e) {
         state.lastSummary = `Could not load quests: ${errText(e)}`;
      }
      dashboardShown = "";
      if (dashboard) return drawDashboard();
      const sections = dashboardSections();
      if (DESKTOP && phoenix.ui.showFloatingPanel) {
         const place = store((s) => s.get("dashboard")) || {};
         dashboard =
            tryUi(() =>
               phoenix.ui.showFloatingPanel({
                  title: "ppqf",
                  sections,
                  width: 380,
                  ...place,
                  onMove: (x, y) => store((s) => s.set("dashboard", { x, y })),
                  onClose: () => {
                     dashboard = null;
                  },
               }),
            ) || null;
         if (dashboard) return undefined;
      }
      tryUi(() => phoenix.ui.openPage({ title: "ppqf", sections }));
      return undefined;
   }

   function refreshUi() {
      drawDashboard();
      if (!phoenix.ui || !phoenix.ui.addUserPanel) return;
      const panel = panelModel();
      const shown = JSON.stringify(panel);
      if (shown === userPanelShown) return;
      userPanelShown = shown;
      tryUi(() => {
         if (userPanel) userPanel.update(panel);
         else if (panel) userPanel = phoenix.ui.addUserPanel(panel);
      });
   }

   async function ticker(run) {
      try {
         while (state.run === run) {
            refreshUi();
            await run.signal.sleep(2 * SECOND);
         }
      } catch (e) {
         if (!(e instanceof Cancelled)) log("debug", "System", `UI ticker: ${errText(e)}`);
      }
   }

   /** Long text goes in a sheet; `ctx.reply` is a one-line toast on desktop. */
   function show(ctx, title, text) {
      if (text.includes("\n") && phoenix.ui.showSheet) {
         tryUi(() => phoenix.ui.showSheet({ title, text }));
      } else if (ctx && ctx.reply) ctx.reply(text);
      else tryUi(() => phoenix.ui.toast(text));
   }

   // Never return a string from here: Discord would send it as a message.
   async function runCommand(action, ref, ctx) {
      const say = (text) => show(ctx, "ppqf", text);
      switch (action) {
         case "start":
            return say(start("command") ? "ppqf started." : "ppqf is already running.");
         case "stop":
            return say(stop("Stopped") ? "ppqf stopped." : "ppqf was not running.");
         case "pause":
            return say(setPaused(true, ref));
         case "resume":
            return say(setPaused(false, ref));
         case "include":
         case "exclude": {
            await ensureQuests();
            if (!ref) return say(`Name a quest to ${action}.`);
            const { quest, error } = findQuest(ref);
            if (error) return say(error);
            setIncluded(action === "include", quest.id);
            return say(`${action === "include" ? "Including" : "Leaving out"} "${quest.name}".`);
         }
         case "panel":
            return openDashboard(true);
         case "log":
            return say(history.slice(-60).join("\n") || "Nothing logged yet.");
         default:
            return say(await statusReport());
      }
   }

   function registerCommand() {
      if (!phoenix.commands || !phoenix.commands.register) return;
      const actions = {
         start: "Start farming",
         stop: "Stop",
         status: "Show progress",
         pause: "Pause everything or one quest",
         resume: "Resume everything or one quest",
         include: "Farm a quest again",
         exclude: "Leave a quest out",
         panel: "Open the dashboard",
         log: "Show recent log lines",
      };
      const quest = { name: "quest", description: "Quest name or id", type: "text" };
      const named = ["pause", "resume", "include", "exclude"];
      const execute = (args, ctx) => {
         const words = String(args || "").trim().split(/\s+/);
         const sub = ctx?.subcommand?.[ctx.subcommand.length - 1];
         const action = sub || ctx?.options?.action || words[0] || "status";
         const ref = ctx?.options?.quest ?? (sub ? args : words.slice(1).join(" "));
         runCommand(String(action), String(ref || "").trim(), ctx).catch((e) => {
            log("error", "System", `/ppqf ${action}: ${errText(e)}`);
            show(ctx, "ppqf", `Failed: ${errText(e)}`);
         });
      };
      const base = { name: "ppqf", description: "pie's phoenix quest farmer", execute };
      try {
         phoenix.commands.register({
            ...base,
            subcommands: Object.keys(actions).map((name) => ({
               name,
               description: actions[name],
               options: named.includes(name) ? [quest] : [],
            })),
         });
      } catch (e) {
         log("debug", "Startup", `No subcommands on this build: ${errText(e)}`);
         tryUi(() =>
            phoenix.commands.register({
               ...base,
               options: [{ name: "action", description: Object.keys(actions).join(", ") }, quest],
            }),
         );
      }
   }

   // ---------------------------------------------------------------- wiring

   /** Listens for a gateway event if this build has it. */
   function onGateway(name, handler) {
      try {
         const event = phoenix.gateway && phoenix.gateway[name];
         if (!event) return false;
         phoenix.on(event, (payload) => {
            try {
               handler(payload || {});
            } catch (e) {
               log("warn", "System", `${name}: ${errText(e)}`);
            }
         });
         return true;
      } catch (e) {
         log("debug", "Startup", `No ${name} event: ${errText(e)}`);
         return false;
      }
   }

   function startFromEnrollment(id) {
      if (state.run || !state.watchArmed || state.ownEnrolls.has(id)) return;
      state.fetchedAt = 0;
      start("you accepted a quest");
   }

   function onQuestStatus(payload) {
      const status = field(payload, "user_status") || payload;
      const id = field(status, "quest_id");
      const owner = field(status, "user_id");
      // Desktop keeps every signed-in account connected.
      if (!id || (owner && state.userId && String(owner) !== state.userId)) return;
      const known = state.quests.get(String(id));
      const wasEnrolled = Boolean(enrolledAt(known));
      mergeStatus(id, status);
      if (!wasEnrolled && field(status, "enrolled_at")) startFromEnrollment(String(id));
      state.run?.wake.resolve();
   }

   function wire() {
      const events = onGateway("questsUserStatusUpdate", onQuestStatus);
      onGateway("questsUserCompletionUpdate", onQuestStatus);
      if (!events) {
         tryUi(() =>
            phoenix.discord.onResponse(
               { method: "POST", pathPrefix: "/quests/", pathSuffix: "/enroll" },
               (res) => {
                  const id = /^\/?quests\/(\d+)\/enroll/.exec(String(res.path || res.url || ""));
                  if (res.status < 300) startFromEnrollment(id ? id[1] : "");
               },
            ),
         );
      }
      const mine = (key) => state.userId && String(key || "").endsWith(`:${state.userId}`);
      onGateway("streamCreate", (payload) => {
         const key = field(payload, "stream_key");
         if (!mine(key)) return;
         state.streamKey = key;
         const run = state.run;
         if (!run) return;
         for (const id of run.awaitingStream) {
            run.skipped.delete(id);
            run.outcomes.delete(id);
         }
         run.awaitingStream.clear();
         run.wake.resolve();
      });
      onGateway("streamDelete", (payload) => {
         if (field(payload, "stream_key") === state.streamKey) state.streamKey = null;
      });
      onGateway("ready", () => {
         adoptUser();
      });
      tryUi(() =>
         phoenix.onAccountSwitch((userId) => {
            if (state.run && state.run.userId && state.run.userId !== String(userId)) {
               stop("Stopped because you switched accounts");
            }
            if (state.userId !== String(userId)) resetAccount(String(userId));
         }),
      );
      tryUi(() =>
         phoenix.onUnload(() => {
            stop("Stopped");
            tryUi(() => dashboard && dashboard.close());
            tryUi(() => userPanel && userPanel());
         }),
      );
   }

   onSetting.watch = (value) => {
      state.watchArmed = value;
   };
   onSetting.bypass = () => {
      const run = state.run;
      if (!run) return;
      for (const id of run.consentSkipped) {
         run.skipped.delete(id);
         run.outcomes.delete(id);
      }
      run.consentSkipped.clear();
      run.wake.resolve();
   };

   settings = defineSettings();
   state.watchArmed = setting("watchForEnrollments", false);
   registerCommand();
   wire();
   adoptUser();
   if (setting("autoStart", false)) start("autostart");
})();
