import { DialogButton } from "@decky/ui";
import { useDeckcordState } from "../../hooks/useDeckcordState";
import { FaMicrophoneAlt, FaMicrophoneAltSlash } from "react-icons/fa";
import { call } from "@decky/api";

const BTN_STYLE = {
  height: "36px",
  width: "36px",
  minWidth: 0,
  padding: 0,
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
} as const;

export function MuteButton() {
  const state = useDeckcordState();
  const muted = !!state?.me?.is_muted;
  return (
    <DialogButton
      onClick={() => {
        call("toggle_mute");
      }}
      style={BTN_STYLE}
    >
      {muted ? <FaMicrophoneAltSlash /> : <FaMicrophoneAlt />}
    </DialogButton>
  );
}
