export function automaticModelRole(check) {
  if (check.cost === "low") return "@tiny";
  if (check.cost === "medium") return "@smol";
  return "@advisor";
}

export function withinTier(check, tier) {
  if (check.mode !== "agentic" || tier === "quality") return true;
  const role = automaticModelRole(check);
  return role === "@tiny" || (tier === "balanced" && role === "@smol");
}
