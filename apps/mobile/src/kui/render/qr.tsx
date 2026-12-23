// `QrCode` on the phone: dark modules on a white tile in either theme, for another device's camera, and a button for the reader
// who is on this one. What it encodes may be a secret: only the picture and the reader's own copy ever hold it.
import { memo, useEffect, useMemo, useState } from "react";
import { View } from "react-native";
import Svg, { Path } from "react-native-svg";
import type { UiElement } from "../../../../../packages/kybern-client/src/ui/contract.ts";
import { uiQr, uiQrCopy, uiQrName, uiQrPath, uiQrSide, UI_QR_QUIET } from "../../../../../packages/kybern-client/src/ui/qr.ts";
import { Button, T } from "../../ui/primitives";
import { useTheme } from "../../ui/theme";
import { useUi, useWidth } from "./context";
import { str } from "./props";

/** Large enough for a camera a hand away, and no larger: the words around it still fit the screen. */
const SIDE = 200, MOST = 260;
const COPIED_MS = 1500;

export const QrCode = memo(function QrCode({ node }: { node: UiElement }) {
  const { dark } = useTheme();
  const { act, interactive } = useUi();
  const room = useWidth();
  const value = str(node.props, "value", ""), label = str(node.props, "label");
  const code = useMemo(() => uiQr(value), [value]);
  const path = useMemo(() => (code ? uiQrPath(code) : ""), [code]);
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), COPIED_MS);
    return () => clearTimeout(timer);
  }, [copied]);
  if (!code) {
    return (
      <T variant="footnote" tone="secondary">
        {value ? "This is too long for a QR code. Ask for a shorter link." : "The QR code is empty."}
      </T>
    );
  }
  const side = uiQrSide(code, SIDE, Math.min(room, MOST)), box = code.size + UI_QR_QUIET * 2;
  return (
    <View style={{ alignItems: "flex-start", gap: 10 }}>
      <View accessible accessibilityRole="image" accessibilityLabel={uiQrName(value, label)} accessibilityIgnoresInvertColors style={{ width: side, height: side, borderRadius: Math.min(12, (side / box) * UI_QR_QUIET), borderCurve: "continuous", overflow: "hidden", backgroundColor: "#FFFFFF", borderWidth: dark ? 0 : 1, borderColor: "#0000001A" }}>
        <Svg width={side} height={side} viewBox={`0 0 ${box} ${box}`} style={{ position: "absolute", left: dark ? 0 : -1, top: dark ? 0 : -1 }}>
          <Path d={path} fill="#000000" />
        </Svg>
      </View>
      {label ? <T variant="label">{label}</T> : null}
      <Button
        size="medium"
        icon={copied ? "checkmark" : "doc.on.doc"}
        label={copied ? "Copied" : uiQrCopy(value)}
        onPress={() => {
          if (!interactive) return;
          act({ kind: "copy", text: value.replace(/[\u0000-\u001f\u007f-\u009f]/g, "") });
          setCopied(true);
        }}
      >
        {uiQrCopy(value)}
      </Button>
    </View>
  );
});
