// A command as people have it (a line copied from a guide) and as Kybern runs it (a program and its arguments, without a shell).

/** Split a command line the way a shell reads quotes and backslashes; line continuations join. */
export function splitCommand(line: string): string[] {
  const text = line.replace(/[ \t]*[\\`^]\r?\n[ \t]*/g, ' ')
  const out: string[] = []
  let word = '', open = false, quote: '"' | "'" | null = null
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!
    if (quote) {
      if (c === quote) quote = null
      else if (c === '\\' && quote === '"' && /["\\$`]/.test(text[i + 1] ?? '')) word += text[++i]
      else word += c
    } else if (c === '"' || c === "'") { quote = c; open = true }
    // A backslash escapes a space, quote or backslash; before anything else it is a Windows path's own.
    else if (c === '\\' && /[\s"'\\$]/.test(text[i + 1] ?? '')) { word += text[++i]; open = true }
    else if (/\s/.test(c)) { if (open || word) out.push(word); word = ''; open = false }
    else word += c
  }
  if (open || word) out.push(word)
  return out
}

/** The line that `splitCommand` reads back as these words. */
export function joinCommand(words: readonly string[]): string {
  return words.map((word) => (word && !/[\s"'$`]|\\["'\\\s$]/.test(word) ? word : `'${word.replaceAll("'", `'"'"'`)}'`)).join(' ')
}
