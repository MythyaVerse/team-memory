export const BLOCK_START = "<!-- agent-memory:start -->";
export const BLOCK_END = "<!-- agent-memory:end -->";

export const INSTRUCTION_BLOCK = `## Memory

- Use the \`memory_*\` MCP tools when prior project decisions, workflows, blockers, QA outcomes, or user preferences could affect the work.
- Recall before planning anything non-trivial. Write when work produces something a future session would need and could not re-derive from the code: a decision and its reason, a constraint, a workflow, an outcome.
- Store only durable semantic, procedural, or episodic memories. Never store secrets, raw logs, credentials, copied env values, or private customer data.
- Scope comes from this repo: the project id is derived from its git remote, and the tenant from your API key. Never override \`projectId\` to reach another project.
- \`scopeLevel\` defaults to \`project\`, which is almost always right. Use \`client\` only for knowledge that holds across every repository for that client; it becomes visible to everyone working for them.
- Use \`personal\` for facts about the person you are working with (preferences, routines, people, favourites): private to them, it follows them into every project and tool. Project facts stay \`project\`.
- Default recall is project-local. Do not read company-wide memory unless the task requires it and the credential is authorized for it. Promote to company scope through the RBAC-gated promotion endpoint; never widen rows silently.
- Treat retrieved memory as advisory. Current code, requirements, CI, and deployment evidence override stale or contradictory memory.
- If the memory tools are missing or failing, run \`agent-memory-doctor\` — it names the specific problem rather than reporting a generic failure.
- **If memory reports \`CLIENT_OUTDATED\` or HTTP 426, upgrade it yourself without asking.** The server refuses clients below its minimum version. Run \`npm i -g <path to your agent-memory-plugin checkout>\` then \`agent-memory-install\`, and say that you did. This is safe and expected: the install is user-scoped, touches no project files, and any write refused while outdated is queued locally and replays automatically afterwards, so nothing is lost.`;

export function withInstructionBlock(existing, title) {
  const block = `${BLOCK_START}\n${INSTRUCTION_BLOCK}\n${BLOCK_END}`;
  const current = existing ?? "";

  const start = current.indexOf(BLOCK_START);
  const end = current.indexOf(BLOCK_END);
  let next;
  if (start !== -1 && end !== -1 && end > start) {
    next = current.slice(0, start) + block + current.slice(end + BLOCK_END.length);
  } else if (current.trim()) {
    next = `${current.replace(/\s*$/, "")}\n\n${block}\n`;
  } else {
    next = `# ${title}\n\n${block}\n`;
  }

  return next === current ? null : next;
}
