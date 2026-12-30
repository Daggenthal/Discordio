import { DialogButton } from "@decky/ui";
import { useDeckcordState } from "../../hooks/useDeckcordState";
import { FaHeadphonesAlt, FaSlash } from "react-icons/fa";
import { call } from "@decky/api";

const BTN_STYLE = {
  height: "36px",
  width: "36px",
  minWidth: 0,
  padding: 0,
  position: "relative" as const,
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
} as const;

export function DeafenButton() {
  const state = useDeckcordState();
  const deafened = !!state?.me?.is_deafened;
  return (
    <DialogButton
      onClick={() => {
        call("toggle_deafen");
      }}
      style={BTN_STYLE}
    >
      <FaHeadphonesAlt />
      {deafened && (
        <FaSlash style={{ position: "absolute", inset: 0, margin: "auto", pointerEvents: "none" }} />
      )}
    </DialogButton>
  );
}
