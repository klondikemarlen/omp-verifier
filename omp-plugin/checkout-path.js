// Literal Git paths are not manifest fields: preserve whitespace and glob characters.
export function validRelativePath(path) {
  return (
    typeof path === "string" &&
    !path.includes("\0") &&
    !path.includes("\\") &&
    !/^[a-z]:/i.test(path) &&
    path.split("/").every((part) => part && part !== "." && part !== ".." && part.toLowerCase() !== ".git")
  );
}
