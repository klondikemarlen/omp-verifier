import { verifierTiers } from "#root/omp-plugin/verifier-mode.js";

const RULE_ID = /^[a-z0-9][a-z0-9-]*:[a-z0-9][a-z0-9-]*$/;
const runOptions = ["--repo", "--rule", "--tier", "--fresh", "--model", "--failures-only", "--help"];
const optionsWithValue = new Set(["--rule", "--tier", "--model", "--handoff", "--max-source-bytes", "--reporter"]);

export function isVerificationRuleId(value) {
  return RULE_ID.test(value);
}

export function splitSlashRunArguments(input) {
  return tokenizeRunArguments(input).args;
}

export function completeSlashRunArguments(input) {
  let tokens;
  try {
    tokens = tokenizeRunArguments(input);
  } catch {
    return null;
  }

  const { args, lastTokenStart } = tokens;
  const optionPrefix = lastTokenStart === undefined ? "" : args.pop();
  const completionStart = lastTokenStart ?? input.length;
  if (input.slice(completionStart) !== optionPrefix) return null;

  const completedOptions = new Set();
  let hasTarget = false;
  let awaitingValue;
  for (const arg of args) {
    if (awaitingValue) {
      awaitingValue = undefined;
    } else if (arg === "--") {
      return null;
    } else if (arg.startsWith("--")) {
      const [option, inlineValue] = arg.split("=", 2);
      completedOptions.add(option);
      if (inlineValue === undefined && optionsWithValue.has(option)) awaitingValue = option;
    } else {
      hasTarget = true;
    }
  }

  const before = `run${input.slice(0, completionStart)}`;
  const complete = (value, label = value) => ({ value: `${before}${value}`, label });
  if (awaitingValue === "--tier") {
    return verifierTiers.filter((tier) => tier.startsWith(optionPrefix)).map((tier) => complete(tier));
  }
  if (awaitingValue === "--model") {
    return ["auto", "advisor"].filter((model) => model.startsWith(optionPrefix)).map((model) => complete(model));
  }
  if (awaitingValue) return null;
  if (!completedOptions.has("--tier") && optionPrefix.startsWith("--tier=")) {
    const tierPrefix = optionPrefix.slice("--tier=".length);
    return verifierTiers.filter((tier) => tier.startsWith(tierPrefix)).map((tier) => complete(`--tier=${tier}`, tier));
  }

  const options = [];
  if (!args.length && "--background".startsWith(optionPrefix)) {
    options.push(complete("--background ", "--background"));
  }
  if (args.length === 1 && args[0] === "--background" && "--final-review".startsWith(optionPrefix)) {
    options.push(complete("--final-review --base ", "--final-review"));
  }
  if (!hasTarget && !completedOptions.has("--repo") && "latest".startsWith(optionPrefix)) {
    options.push(complete("latest"));
  }
  for (const option of runOptions) {
    if (!option.startsWith(optionPrefix) || completedOptions.has(option)) continue;
    if (option === "--repo" && hasTarget) continue;

    let value = option;
    if (option === "--rule") value += "=";
    else if (optionsWithValue.has(option)) value += " ";
    options.push(complete(value, option));
  }
  return options;
}

// Quotes group literal argv; shell evaluation and expansion are not supported.
function tokenizeRunArguments(input) {
  const args = [];
  let value = "";
  let start;
  let quote;
  for (let index = 0; index < input.length; index++) {
    const character = input[index];
    if (!quote && /\s/.test(character)) {
      if (start !== undefined) {
        args.push(value);
        value = "";
        start = undefined;
      }
      continue;
    }

    start ??= index;
    if (character === "\\" && quote !== "'") {
      index++;
      if (index === input.length) throw new Error("Unfinished escape in /verifier run arguments");
      value += input[index];
    } else if (character === quote) {
      quote = undefined;
    } else if (!quote && (character === '"' || character === "'")) {
      quote = character;
    } else {
      value += character;
    }
  }

  if (quote) throw new Error("Unclosed quote in /verifier run arguments");
  if (start !== undefined) args.push(value);
  return { args, lastTokenStart: start };
}
