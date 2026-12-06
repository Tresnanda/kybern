// A note whose body opens with its own title as a heading (`# Project brief`
// under the title "Project brief") shows the title once: the page drops that
// heading, and the list's preview drops the title words it starts with.

const normal = (text: string) => text.replace(/\s+/g, " ").trim().toLowerCase();

/** The body without a first heading that repeats the title. */
export function bodyWithoutTitle(body: string, title: string): string {
  const want = normal(title);
  if (!want) return body;
  const lines = body.split("\n");
  const first = lines.findIndex((line) => line.trim() !== "");
  if (first < 0) return body;
  const heading = /^\s{0,3}#{1,6}\s+(.*?)\s*#*\s*$/.exec(lines[first]!);
  if (!heading || normal(heading[1]!) !== want) return body;
  let next = first + 1;
  while (next < lines.length && lines[next]!.trim() === "") next++;
  return lines.slice(next).join("\n");
}

/** The list preview (plain text, title first when the body repeats it) without the repeated title. */
export function previewWithoutTitle(preview: string, title: string): string {
  const want = normal(title);
  const text = preview.trim();
  if (!want || !normal(text).startsWith(want)) return preview;
  // Walk the preview's characters until the title's words are consumed.
  let i = 0;
  let matched = 0;
  const flat = want.replace(/ /g, "");
  while (i < text.length && matched < flat.length) {
    if (!/\s/.test(text[i]!)) matched++;
    i++;
  }
  if (i < text.length && !/\s/.test(text[i]!)) return preview;
  return text.slice(i).trim();
}
