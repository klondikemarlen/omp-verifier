export function memberIds(rows, team) {
  const matches = rows.filter(row => row.team === team).map(row => row.id);
  return [...new Set(matches)];
}
