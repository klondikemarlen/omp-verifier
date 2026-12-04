export function historyPage(rows, offset, limit) {
  return rows.toSorted((a, b) => b.time - a.time)
    .slice(offset, offset + limit)
    .map(row => row.id);
}
