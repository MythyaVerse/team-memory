export const SAVE_RULES = `Save only what a future session needs and cannot re-derive: a decision and the reason for it, a constraint, a workflow (how something is done here), or an outcome.
Do not save what the repository or git already records (code, configuration, documentation, commit history), nor raw logs or the current state of a task.
Never save secrets, credentials, tokens, passwords, keys, env values or private customer data.
Pick the kind:
- semantic: a fact or a decision;
- procedural: a how-to, a way of doing something here;
- episodic: a dated event, something that happened.
Write a one-line summary under 160 characters that says the thing itself, not that something exists.
Set aboutProject when the memory is about another project than the folder you are in.
Tags come only from memory_tags (client:, product:, team:, topic:); never invent a tag.
Set supersedes to the id of an older memory this one replaces, so the old one stops showing.
Handoffs are short-lived: they expire in 7 days, so keep lasting knowledge in its own memory.
One memory holds one thing; split unrelated points.
If nothing is worth saving, save nothing.`;
