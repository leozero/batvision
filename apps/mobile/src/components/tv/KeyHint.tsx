import { Text, View } from "react-native";
import { COLORS } from "../../lib/colors";
import { TV_SIZE } from "../../lib/tv";

/** What a key of the remote does: "(OK) Play". */
export function KeyHint({ keyLabel, label }: { keyLabel: string; label: string }) {
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
      <View
        style={{
          height: 18,
          minWidth: 22,
          paddingHorizontal: 5,
          borderRadius: 9,
          borderWidth: 1,
          borderColor: COLORS.faint,
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        <Text style={{ color: COLORS.fg, fontSize: 10, fontWeight: "700" }}>{keyLabel}</Text>
      </View>
      <Text style={{ color: COLORS.muted, fontSize: TV_SIZE.small }}>{label}</Text>
    </View>
  );
}
