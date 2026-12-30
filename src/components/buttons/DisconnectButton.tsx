import { call } from "@decky/api";
import { DialogButton } from "@decky/ui";
import { useState } from "react";
import { FaPhoneSlash } from "react-icons/fa";

// Leave the call: red with a hang-up icon, like Discord's own button.
// Only shown while you're in a call (it does nothing otherwise).
export function DisconnectButton() {
  const [focused, setFocused] = useState(false);
  const [hovered, setHovered] = useState(false);
  const active = focused || hovered;
  const on = () => setFocused(true);
  const off = () => setFocused(false);
  return (
    <DialogButton
      onClick={() => {
        call("disconnect_vc");
      }}
      onFocus={on}
      onBlur={off}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      {...({ onGamepadFocus: on, onGamepadBlur: off } as any)}
      style={{
        height: "36px",
        width: "36px",
        minWidth: 0,
        padding: 0,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        background: "#da373c",
        color: "#fff",
        cursor: "pointer",
        boxShadow: active ? "0 0 0 3px #fff, 0 0 12px rgba(255,255,255,0.6)" : "none",
        filter: active ? "brightness(1.2)" : "none",
      }}
    >
      <FaPhoneSlash />
    </DialogButton>
  );
}
