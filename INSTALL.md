# Install Team Memory for someone

Use these steps when someone asks you to install Team Memory. Pick a folder they can keep. Ask where to put it if that is unclear. If there is already a clone, use it.

```sh
git clone https://github.com/MythyaVerse/team-memory.git
```

Keep the `team-memory` folder after setup. The installed Team Memory command uses files in that folder.

If the person has never opened their agent on this computer, ask them to open it once before setup. This lets setup connect the agent so it can recall memories automatically.

Run this from inside the `team-memory` folder. The same command works on Windows, macOS and Linux.

```sh
node setup.mjs
```

Setup starts the local server, saves the access key, connects the installed agents and checks the connection. Never open, print or copy the contents of `memory.env` into a message or log. Run setup to recover a lost key. It saves the new key without showing it and saves a private backup of `memory.env` before replacing a saved key.

## If setup stops

Follow the message it prints. Run the same setup command again after you fix the problem.

| What setup reports | What to do |
| --- | --- |
| Node.js, Git or Docker is missing | Install the missing program. Setup needs Node.js 20 or newer and Docker Engine 26 or newer. |
| Docker Compose is missing or too old | Install Docker Compose 2.26 or newer. Current Docker Desktop includes Compose. |
| Docker is stopped | Ask the person to start Docker Desktop or Docker Engine. |
| `MEMORY_API_KEY` is set in the terminal environment | Clear that variable before running the setup command again. |
| Another Team Memory server is already set up | Ask whether to keep that server or switch to this computer. If they choose to switch, run `node setup.mjs --replace`. Setup backs up the old settings first. If the server address comes from the terminal environment, clear the old settings there first. |
| The server does not start | Check the Team Memory containers in Docker. If port 8080 is in use, find out which app is using it and ask the person before stopping it. Keep keys and settings file contents out of anything you share. |
| The connection check fails and setup says it kept the saved key | Ask before running `node setup.mjs --replace`. It creates a new local administrator key. If the local server already has an administrator key, any other agent using it will need the new one. |
| A key, file permission, tool install or connection check fails | Use the message from setup to fix the problem. If you need help, share the error with keys and settings file contents removed. |

## Restart and try it

Tell the person that Team Memory is installed and ask them to restart their agent. Ask them to open a folder they use and try this sentence.

> Save to team memory: I like short answers.

Ask them to open a new session in the same folder and try this sentence.

> Look in Team Memory and tell me how I like my answers.

The agent should recall that they like short answers. If they have trouble, run `agent-memory-doctor` to check the connection. Treat its output as private until you have checked it for settings and keys.

## Uninstall

Run the following command from the `team-memory` folder. It stops the server and removes the tools and agent connections. It keeps the person's memories and key.

```sh
node setup.mjs --uninstall
```

Use `node setup.mjs --uninstall --delete-data` only if the person asks to permanently delete their local memories and key as well. The command deletes the Docker storage shared by all copies on this computer and removes the local server settings from `memory.env`. Ask the person to restart their agent after either command.

Uninstall keeps the Docker images used to run Team Memory. To free that disk space, remove the images that no other app on this computer uses.

```sh
docker image rm agent-memory-api:local pgvector/pgvector:pg17 redis:7-alpine
```
