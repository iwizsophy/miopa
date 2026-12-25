// JSON.parse accepts duplicate keys and keeps the last value. A policy with
// two entries for a selector or control is ambiguous, including escaped keys.
// Run only after JSON.parse has established valid syntax.
export function parsePolicyJson(text: string): unknown {
  const value: unknown = JSON.parse(text);
  const stack: Set<string>[] = [];
  for (const match of text.matchAll(/"(?:[^"\\]|\\.)*"\s*:?|[{}]/g)) {
    const token = match[0];
    if (token === "{") stack.push(new Set());
    else if (token === "}") stack.pop();
    else if (token.endsWith(":")) {
      const key = JSON.parse(token.slice(0, -1));
      const keys = stack.at(-1)!;
      if (keys.has(key)) throw new SyntaxError("Duplicate JSON key in policy.");
      keys.add(key);
    }
  }
  return value;
}
