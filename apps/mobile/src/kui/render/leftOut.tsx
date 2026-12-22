// The line under a part that shows only the first stretch of its data (`UI_DRAW`): what is here, and of how many.
import { leftOut } from "../../../../../packages/kybern-client/src/ui/draw.ts";
import { T } from "../../ui/primitives";

export function LeftOut({ shown, total, noun }: { shown: number; total: number; noun: string }) {
  const text = leftOut(shown, total, noun);
  return text ? (
    <T variant="footnote" tone="secondary" style={{ marginTop: 8 }}>
      {text}
    </T>
  ) : null;
}
