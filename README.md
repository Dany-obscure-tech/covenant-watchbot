# covenant-watchbot

A tiny watchdog for a private Discord server's bots, run by GitHub Actions every 5 minutes.

The main bot edits one status message every 2 minutes while it runs. `check.mjs` reads when that message was last
edited; if it is more than 10 minutes old, the bots are down, and it gives a ready-made emergency role (Discord's own
kick, ban and timeout permissions) to the moderators and posts one alert. The main bot takes the role away again when
it is back.

- **Settings are repository secrets** (`WATCHBOT_TOKEN`, `WATCHBOT_CONFIG`), never in the code. The run logs only say
  "online" / "offline", with no names or IDs.
- The bot needs only **Manage Roles** and **View Channels**, and its role sits below the moderator role, so it can't hand out
  anything above the emergency role.
- **Run workflow** (Actions tab → Watch the bots) checks right away.
- Twice a month the workflow re-enables itself through GitHub's API, so GitHub's 60-day pause for timed workflows in
  inactive public repos never kicks in. If it ever does, GitHub emails the owner; Actions → Watch the bots → Enable workflow.
