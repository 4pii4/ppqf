# ppqf: pie's phoenix quest farmer

Completes Discord quests on **Discord Phoenix** (the native client) with the
[Sunbird](https://sunbird.tools) loader. A port of
[nyxxbit/discord-quest-completer](https://github.com/nyxxbit/discord-quest-completer)
(OrionQuests, MIT).

The whole thing is one file, [`ppqf.js`](ppqf.js).

> [!WARNING]
> Automating quests breaks Discord's terms of service. Discord has been
> suspending quest access and flagging accounts for it since April 2026. Use it
> at your own risk.

## Install

In Discord: **User Settings → Plugins**, install a plugin from a local file, and
pick `ppqf.js`. It asks for `gateway`, `discord` and `http`. Nothing runs until you
press Start.

## Use

Press **Start farming** on the plugin's settings page, or:

| Command | Does |
| --- | --- |
| `/ppqf start` / `stop` | Start or stop farming |
| `/ppqf status` | Progress per quest, Orb balance, unclaimed count |
| `/ppqf pause [quest]` / `resume [quest]` | Pause all, or one quest by name or id |
| `/ppqf exclude <quest>` / `include <quest>` | Leave a quest out, remembered per account |
| `/ppqf panel` | Dashboard with a switch per quest |
| `/ppqf log` | Recent log lines |

On desktop a small progress panel sits above your account row while it runs.

## Quest types

| Type | How | Live tested |
| --- | --- | --- |
| Video | Reports watch time every 7 to 9.5 s | Yes, two quests |
| Play a game | Heartbeat about every 60 s with the game's real executable name. Desktop only | Simulated only |
| Stream | Heartbeats under your own stream. You must Go Live with a viewer | Simulated only |
| Activity | Heartbeat every 19 to 22 s under one of your DM or voice channels | Simulated only |
| Achievement in activity | Heartbeat, then the optional bypass | Simulated only |

Console-only quests and in-game achievements are skipped, with the reason.

"Simulated" means the test suite's fake backend. The account used for testing had
no unfinished quest of those types. Their inputs (executable names, channel
lookup, authorized-app list) were checked read-only against the real client.

Also checked by clicking through the real client: the settings page, `/ppqf`
commands, progress panel, dashboard, pause, resume, exclude, stop and the bypass
consent dialog. The panel, pause and consent checks used made-up quests that sent
no quest requests.

A successful claim has not been seen. Discord answered the test claim with a
captcha, for Phoenix's own button as well as for ppqf.

## Safety behaviour

- One queue for all quest requests, 1.2 to 1.8 s apart, with `retry_after` and
  global rate limits honoured.
- Stops on a quest suspension or enrollment block, a rejected session, an account
  switch, or a quest list it doesn't understand.
- Gives up on a quest after repeated failures, missing or stalled progress, or 25
  minutes (longer when the quest itself needs longer).
- Claiming is off by default. Captchas are left to you.
- The achievement bypass is **off** by default. It briefly authorizes a
  third-party activity on your account, then revokes only what it added.
- Uses the app's own session headers. The claim body matches one captured from
  Phoenix. Progress and accept bodies follow Phoenix's binary; `is_targeted` on
  accept is inferred.

## Differences from OrionQuests

- It doesn't inject a fake process. It sends the game heartbeats itself, so your
  status never shows the game. "Hide activity" and "session tail" have no
  equivalent.
- Without a fake process, it never sends `executable_fingerprint`, a native
  attestation that the real client can attach. Discord could start requiring it,
  or treat its absence as a sign.
- Executable names come from Discord's detectable-games list, which Phoenix uses.
  OrionQuests reads `/applications/public`, which no longer carries them.
- Sounds are notifications: Sunbird has no audio API.
- The bypass can't refuse HTTP redirects, because `phoenix.fetch` always follows
  them.
- Console pasting, the userscript, Vencord and installer modes are gone.

## Across Phoenix builds

ppqf uses only Sunbird's documented `phoenix` API and Discord's REST API: no
hooks, native code, view names or binary offsets. Gateway events, panels and
subcommands are feature-detected. What can still break it is Discord changing the
quest API, in which case it stops and says so rather than guessing.

## Develop

```sh
node --test test/ppqf.test.mjs
```

The tests run `ppqf.js` against a fake `phoenix` object on a virtual clock.
