// An `Image` whose source needs the daemon's token. Android's image loader drops `source.headers`, so the daemon answered
// every chat image, attachment and space logo with 401 there. On Android such a source is downloaded with the header
// into the cache and shown from the file; iOS sends the header itself and loads it directly. A machine reached over Kybern
// Connect has no address an image loader knows: its pictures come through the channel into a file on both.
import { useEffect, useState, type ComponentProps } from "react";
import { Image, Platform, type ImageSourcePropType } from "react-native";
import { isConnectUrl } from "../../../../packages/kybern-client/src/connect/route";
import { loadToFile } from "../state/assetFile";

type Source = { uri: string; headers?: Record<string, string> };
type Props = Omit<ComponentProps<typeof Image>, "source"> & { source: ImageSourcePropType | Source | undefined };

const needsDownload = (source: Props["source"]): source is Source & { headers: Record<string, string> } =>
  !!source && typeof source === "object" && !Array.isArray(source) &&
  typeof (source as Source).uri === "string" && !!(source as Source).headers &&
  (isConnectUrl((source as Source).uri) || (Platform.OS === "android" && /^https?:/i.test((source as Source).uri)));

export function AuthedImage({ source, onError, ...props }: Props) {
  const download_ = needsDownload(source);
  const [file, setFile] = useState<{ from: string; uri: string } | null>(null);
  useEffect(() => {
    if (!needsDownload(source)) return;
    let live = true;
    loadToFile(source).then(
      (uri) => live && setFile({ from: source.uri, uri }),
      (error: unknown) => live && onError?.({ nativeEvent: { error: String((error as Error)?.message ?? error) } } as never),
    );
    return () => {
      live = false;
    };
  }, [download_ ? source.uri : null]);
  if (!download_) return <Image {...props} source={source as ImageSourcePropType | undefined} onError={onError} />;
  const shown = file?.from === source.uri ? { uri: file.uri } : undefined;
  return <Image {...props} source={shown} onError={onError} />;
}
