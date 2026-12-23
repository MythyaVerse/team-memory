# Team memory

Memory for coding agents (Claude Code, Codex, Cursor) that runs on your own machine. An agent saves decisions, workflows and facts, and recalls them in later sessions.

## Install: tell your agent

> Install Team Memory from https://github.com/MythyaVerse/team-memory

Start Docker if your agent asks. When setup finishes, restart your agent so it can use Team Memory. The [install guide](INSTALL.md) has the steps your agent follows.

### Or run it yourself

Download Team Memory with this command.

```sh
git clone https://github.com/MythyaVerse/team-memory.git
```

Open a terminal in the new `team-memory` folder and run setup.

```sh
node setup.mjs
```

Keep the folder in place. Your agent uses the tools installed from it. Run `node setup.mjs` again after you update the folder with `git pull`.

## What you need

- git, to clone the repository.
- Docker Engine 26 or newer with Docker Compose 2.26 or newer, to run the server.
- Node.js 20 or newer, to install the agent side.
- Claude Code, Codex, Cursor or OpenCode. Open your agent once before setup so it creates its settings folder.

No AWS account and no model key are needed to start.

## What you get

- A server with Postgres (pgvector) and Redis, started with Docker.
- Access keys, so each person or agent reads only what it is allowed to read.
- An MCP server with tools to save, search and recall memories, and hooks that recall automatically.
- Word search with no model at all. With any OpenAI-compatible endpoint (OpenAI, Ollama, LM Studio, vLLM) you also get meaning search, fact extraction and answers.

Setup starts the server, saves the key, connects your agents and checks that the connection works. It shows the location of `memory.env`, the private file that holds your key. Keys created by setup have full administrator access. Treat the file and its backups like passwords.

Run one copy per machine. Every copy on the same machine uses the same Docker storage.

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

## Check that it works

Open your agent in a folder you use. The folder needs no Git setup. Each folder without a Git remote gets its own memory. Copies of the same Git repository share memory when they use the same remote.

Ask your agent to remember one thing.

> Save to team memory: I like short answers.

Say "team memory", or the agent may use its own built-in memory instead.

Open a new session in the same folder and ask for it back.

> What did I ask you to remember about my answers?

The agent recalls the memory in the new session. If it does not, run `agent-memory-doctor` and read what it names.

## Recover a lost key

Run `node setup.mjs` again in the `team-memory` folder. If `MEMORY_API_KEY` is set in your terminal environment, clear it first. Setup keeps a saved local key if the server accepts it or needs a project scope to check it. If the connection check then fails, setup tells you how to create a new key with `node setup.mjs --replace`.

If there is no saved local key or the server rejects it, setup creates a new key. To create a new local key on purpose or to switch from a different server, run `node setup.mjs --replace`. Setup backs up `memory.env` before replacing a saved key. If the local server already has an administrator key, setup uses `POST /v1/admin/users/owner/rotate` to replace it, and the old administrator key stops working within a minute.

## Uninstall Team Memory

Run `node setup.mjs --uninstall` from the `team-memory` folder to remove the tools and stop the server. This keeps your memories and saved settings. Restart your agent after uninstalling.

To also remove the local Docker storage and the saved key for this server, run `node setup.mjs --uninstall --delete-data`. This permanently deletes the memories in that storage, even if you have two copies of the `team-memory` folder. Backups and files left in folders where you used Team Memory can still hold local logs or settings.

## Keep it private

Setup runs the server on `127.0.0.1:8080`, which only this computer can reach. If you make the server available to other computers, put it behind a proxy that encrypts connections. The server keeps your memories in Docker storage on your computer. If you choose a model, Team Memory sends memory text to the model you choose. Team Memory uses your own server address and key. A folder's settings cannot override those when you have your own key.

## Benchmarks

Self-reported, not independently reproduced: 93.8% on LoCoMo (reading the whole conversation scores 94.3%) and 92.2% on LongMemEval, measured with Amazon Bedrock models. Other models give other results.

## Security and contributions

See [SECURITY.md](SECURITY.md) and [CONTRIBUTING.md](CONTRIBUTING.md).

Team Memory is source-available under PolyForm Noncommercial 1.0.0. You can use it for personal and other noncommercial purposes. The licence forbids commercial use and offering Team Memory as a hosted service. See the full [licence](LICENSE).
