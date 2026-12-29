import { parse, SvgAst, type JsxAST } from "react-native-svg";
import marks from "../generated/provider-marks.json";
import type { ProviderKind } from "../state/protocol";
import { useTheme } from "./theme";
/** An agent without a mark of its own (an ACP agent, a newer daemon's harness): a plain rounded square with a prompt. */
const GENERIC_MARK = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><rect x="3.5" y="4.5" width="17" height="15" rx="3.5"/><path d="m8 10 2.5 2L8 14"/><path d="M13 14h3"/></svg>';

/**
 * Parsed marks, by XML (mark and ink). `SvgXml` parses its string again in every row it mounts in, on the JavaScript
 * thread, while a list is being flung; a handful of marks in two or three inks are parsed once instead.
 */
const parsed = new Map<string, JsxAST | null>();
export function markAst(xml: string): JsxAST | null {
  let ast = parsed.get(xml);
  if (ast === undefined) {
    try {
      ast = parse(xml);
    } catch {
      ast = null;
    }
    if (parsed.size >= 48) parsed.clear();
    parsed.set(xml, ast);
  }
  return ast;
}

export function ProviderMark({
  kind,
  size = 20,
  color,
}: {
  kind: ProviderKind;
  size?: number;
  color?: string;
}) {
  const { colors, dark } = useTheme();
  const source = (kind === "opencode" && dark ? marks.opencodeDark : (marks as Record<string, string>)[kind]) ?? GENERIC_MARK;
  const ink = color ?? colors.ink;
  // Resolve XML paint explicitly: currentColor inheritance can stay black on native.
  // Keep the original brand colors and gradients for non-monochrome artwork.
  const ast = markAst(source.replaceAll("currentColor", ink));
  return <SvgAst ast={ast} override={{ width: size, height: size, color: ink, accessible: false }} />;
}
