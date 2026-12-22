// `Image`: a workspace picture, read through the thread's machine, or an `https:` one. A remote picture loads by itself
// only when its address is written in the block (`uiImageAccess`); otherwise it is a quiet row that names the host and
// loads on tap.
import { memo, useState } from "react";
import { Image as NativeImage, View } from "react-native";
import type { UiElement } from "../../../../../packages/kybern-client/src/ui/contract.ts";
import { uiImageAccess } from "../../../../../packages/kybern-client/src/ui/images.ts";
import { threadImageSource } from "../../state/machineRequests";
import { AuthedImage } from "../../ui/AuthedImage";
import { Icon, T } from "../../ui/primitives";
import { radius, useTheme } from "../../ui/theme";
import { alpha, useKept, useUi, useWidth } from "./context";
import { num, str } from "./props";
import { GroupSurface, PressRow, RowLine } from "./surface";

/** The shape of each picture once loaded, so one drawn again is its size at once. */
const shapes = new Map<string, number>();

export const Image = memo(function Image({ node }: { node: UiElement }) {
  const { colors, dark } = useTheme();
  const { threadId, source, interactive } = useUi();
  const width = useWidth();
  const src = str(node.props, "src", "");
  const alt = str(node.props, "alt", "");
  const [allowed, allow] = useKept(`${node.id}:${src}`, () => false);
  const [failed, setFailed] = useState("");
  const [shape, setShape] = useState(() => shapes.get(src));
  const remote = /^https:\/\//i.test(src);
  const access = uiImageAccess(src, source());
  if (access.kind === "ask" && !allowed) {
    const { host } = access;
    return (
      <GroupSurface>
        <PressRow accessibilityRole="button" accessibilityLabel={`${alt || "Picture"} from ${host}. Not loaded`} accessibilityHint="Loads it" disabled={!interactive} onPress={() => allow(true)}>
          <RowLine>
            <Icon name="photo" size={20} color={colors.secondary} />
            <View style={{ flex: 1, minWidth: 0 }}>
              <T variant="label" numberOfLines={2}>
                {alt || "Picture"}
              </T>
              <T variant="footnote" tone="secondary" numberOfLines={1} ellipsizeMode="head">
                {`From ${host}`}
              </T>
            </View>
            <T variant="label" tone="accent">
              Load
            </T>
          </RowLine>
        </PressRow>
      </GroupSurface>
    );
  }
  const file = access.kind === "refused" ? undefined : remote ? { uri: src } : threadId ? threadImageSource(threadId, src.replace(/^\.\//, "")) : undefined;
  if (!file || failed === src) {
    return (
      <View accessible accessibilityRole="image" accessibilityLabel={`${alt || "Picture"}. Unavailable`} style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
        <Icon name="photo" size={18} color={colors.muted} />
        <T variant="footnote" tone="secondary" style={{ flex: 1 }}>
          {alt ? `${alt} (picture unavailable)` : "Picture unavailable"}
        </T>
      </View>
    );
  }
  // The author's height, else the picture's own shape up to a 4:5 portrait; a calm 16:10 until it is known.
  const asked = num(node.props, "height");
  const height = asked ? Math.min(asked, 480) : Math.round(width / Math.max(0.8, shape ?? 1.6));
  const props = {
    accessibilityLabel: alt || "Picture",
    accessibilityIgnoresInvertColors: true,
    resizeMode: "cover" as const,
    style: { width: "100%" as const, height, backgroundColor: colors.raised },
    onLoad: (event: { nativeEvent: { source?: { width: number; height: number } } }) => {
      const size = event.nativeEvent.source;
      if (!size?.width || !size.height) return;
      if (shapes.size > 200) shapes.clear();
      shapes.set(src, size.width / size.height);
      setShape(size.width / size.height);
    },
    onError: () => setFailed(src),
  };
  return (
    <View style={{ borderRadius: radius.md, borderCurve: "continuous", overflow: "hidden" }}>
      {remote ? <NativeImage source={file} {...props} /> : <AuthedImage source={file} {...props} />}
      <View pointerEvents="none" style={{ position: "absolute", top: 0, bottom: 0, left: 0, right: 0, borderRadius: radius.md, borderCurve: "continuous", borderWidth: 1, borderColor: alpha(dark ? "#FFFFFF" : "#000000", 0.1) }} />
    </View>
  );
});
