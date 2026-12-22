# Team memory

Memory for coding agents (Claude Code, Codex, Cursor) that runs on your own machine. An agent saves decisions, workflows and facts, and recalls them in later sessions.

**Licence:** source-available under PolyForm Noncommercial 1.0.0. Free for personal and other noncommercial use. You may not use it commercially or offer it as a hosted service. It is not an open-source licence. The full text is in [LICENSE](LICENSE).

The public repository is <https://github.com/MythyaVerse/team-memory>.

## What you need

- git, to clone the repository.
- Docker Engine 26 or newer with Docker Compose 2.26 or newer, to run the server.
- Node.js 20 or newer, to install the agent side.
- Claude Code, Codex or Cursor.

No AWS account and no model key are needed to start.

## What you get

- A server with Postgres (pgvector) and Redis, started with Docker.
- Access keys, so each person or agent reads only what it is allowed to read.
- An MCP server with tools to save, search and recall memories, and hooks that recall automatically.
- Word search with no model at all. With any OpenAI-compatible endpoint (OpenAI, Ollama, LM Studio, vLLM) you also get meaning search, fact extraction and answers.

## Start

Clone the repository, then start the stack from its folder:

```sh
git clone https://github.com/MythyaVerse/team-memory.git
cd team-memory
docker compose up -d
docker compose run --rm first-key
```

The first start writes the database password, the Redis password and a root key into a Docker volume, once. `first-key` waits for the server, creates one user key and prints it. **That key has full administrator access.** Keep it somewhere safe: it is printed once, and a second run prints no key.

Docker prints its own progress lines around the key (containers waiting, healthy and so on). The key is the one line that is not progress.

The server listens on 127.0.0.1:8080 only. These commands are the same in PowerShell.

After you update your clone with `git pull`, rebuild the server with `docker compose up -d --build`, or the old version keeps running.

Run one copy per machine. The compose project name is fixed, so a second clone uses the same Docker volumes, and `docker compose down -v` in either one deletes the data of both.

## Add a model (optional)

Without a model the service stores and searches words only. For meaning search, fact extraction and answers, copy `.env.example` to `.env`, set the base URL and at least one model, then run `docker compose up -d` again.

```sh
cp .env.example .env
```

In PowerShell the copy is:

```powershell
Copy-Item .env.example .env
```

For Ollama on the same machine, download both models first:

```sh
ollama pull nomic-embed-text
ollama pull llama3.1
```

The four settings are:

```sh
MEMORY_OPENAI_BASE_URL=http://host.docker.internal:11434/v1
MEMORY_OPENAI_EMBEDDING_MODEL=nomic-embed-text
MEMORY_OPENAI_CHAT_MODEL=llama3.1
MEMORY_EMBEDDING_DIM=768
```

`MEMORY_EMBEDDING_DIM` must be the size of the vector your embedding model makes: 768 for `nomic-embed-text`, 1536 for `text-embedding-3-small`. Choose it before you save your first memory, because a wrong size is refused at start. `.env` may hold a model key once you fill it in, so keep it private.

If the embedding model you set is not running or not downloaded, saving and searching fail.

On Linux, Ollama listens on localhost only, which a container cannot reach. Start it with `OLLAMA_HOST=0.0.0.0` and keep port 11434 closed to other machines. The compose file already gives the server the name `host.docker.internal`.

## Connect your agent

Start Claude Code or Codex once before you install, if you never have. `agent-memory-install` adds their hooks only when their settings folder (`~/.claude`, `~/.codex`) exists.

From the folder you cloned:

```sh
npm i -g .
agent-memory-install
```

Keep the cloned folder: `npm i -g .` links to it, so moving or deleting it breaks the commands.

`agent-memory-install` registers the MCP server with every agent it finds (Claude Code, Codex, Cursor, OpenCode) and adds lifecycle hooks for Claude Code and Codex, so recall and capture happen automatically. It merges into each config file and backs it up first. `agent-memory-install --check` reports what it would change without changing it.

Then create the folder for your settings:

```sh
mkdir -p ~/.agent-memory
```

In PowerShell:

```powershell
New-Item -ItemType Directory -Force "$env:USERPROFILE\.agent-memory"
```

In it, create the file `memory.env` with two lines, using the key printed above:

```sh
MEMORY_API_URL=http://127.0.0.1:8080
MEMORY_API_KEY=your-key
```

On Windows the same file is `%USERPROFILE%\.agent-memory\memory.env`.

`agent-memory-doctor` checks the setup and names anything that is wrong. Fix any line marked `FAIL`. It may also warn about `.mcp.json`, `AGENTS.md`, `CLAUDE.md`, a project registry or agents you do not use; those are optional. Restart your agent so it loads the tools. In a repository with a git remote the project id comes from the remote, so there is no per-repo setup.

## Check that it works

In a repository with a git remote, ask your agent to remember one thing:

> Save to team memory: the staging deploy runs on Fridays.

Say "team memory", or the agent may use its own built-in memory instead.

Open a new session and ask for it back:

> What do you know about the staging deploy?

The agent recalls the memory in the new session. If it does not, run `agent-memory-doctor` and read what it names.

To see the stored row, run this in the folder you cloned:

```sh
docker compose exec postgres psql -U agent_memory -d agent_memory -c "select created_at, content from memory_items order by created_at desc limit 5"
```

## Lost your key?

`first-key` does not print a key a second time. Replace it with a new one, from the folder you cloned:

```sh
docker compose exec api node -e "fetch('http://127.0.0.1:8080/v1/admin/users/owner/rotate',{method:'POST',headers:{'x-memory-api-key':require('fs').readFileSync('/data/root-key','utf8').trim()}}).then(r=>r.json()).then(j=>console.log(j.apiKey||j.error))"
```

It prints the new key for the user `owner`; put your user id in its place if you named one. Update `memory.env`. The old key stops working within a minute.

## Stop and delete everything

```sh
docker compose down
```

That stops the containers and keeps the data. To delete every memory, every key and the generated passwords as well:

```sh
docker compose down -v
```

The Docker volumes are the only place the data lives, so `down -v` is the whole deletion.

## Remove the agent side

`agent-memory-install` added these: the `~/.claude.json` entry always, the rest only for an agent it found. Delete them by hand:

| Agent | File | Delete |
| --- | --- | --- |
| Claude Code | `~/.claude.json` | `memory` under `mcpServers` |
| Claude Code | `~/.claude/settings.json` | under `hooks`, every command starting `agent-memory-hook` (SessionStart, PreCompact, PostCompact, UserPromptSubmit, PreToolUse, SubagentStart, Stop) |
| Codex | `~/.codex/config.toml` | the `[mcp_servers.memory]` section |
| Codex | `~/.codex/hooks.json` | under `hooks`, every command starting `agent-memory-hook` (SessionStart, PreCompact, PostCompact, UserPromptSubmit, Stop) |
| Cursor | `~/.cursor/mcp.json` | `memory` under `mcpServers` |
| OpenCode | `~/.config/opencode/opencode.json` | `memory` under `mcp`, `servers` |

Each repository where the hooks ran also holds a `.agent-memory` folder of logs and state; delete it too. The installer left a copy of each file it changed, named `<file>.bak-<time>`. Then run `npm uninstall -g agent-memory-plugin` and delete `~/.agent-memory`. In PowerShell that delete is:

```powershell
Remove-Item -Recurse -Force "$env:USERPROFILE\.agent-memory"
```

## Keep it private

The server listens on 127.0.0.1 only. Put it behind your own TLS proxy before other machines use it. Your memories stay in Docker volumes on your machine; if you set a model endpoint, memory text is sent to that endpoint. Use the agent side only in repositories you trust, because a repository's own files can change which memories are read and written.

## Benchmarks

Self-reported, not independently reproduced: 93.8% on LoCoMo (reading the whole conversation scores 94.3%) and 92.2% on LongMemEval, measured with Amazon Bedrock models. Other models give other results.

## Security and contributions

See [SECURITY.md](SECURITY.md) and [CONTRIBUTING.md](CONTRIBUTING.md).
