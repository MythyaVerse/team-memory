export function personalRows(alias: string, actor: string, privileged = "false"): string {
  const prefix = alias ? `${alias}.` : "";
  return `(${prefix}scope_level = 'personal' AND (${privileged}::boolean OR ${prefix}user_id = ${actor}))`;
}
