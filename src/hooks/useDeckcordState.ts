import { call, addEventListener, removeEventListener } from "@decky/api";
import { useEffect, useState } from "react";

export function useDeckcordState() {
  const [state, setState] = useState<any | undefined>();

  useEffect(() => {
    let alive = true;
    call("get_state")
      .then((s) => alive && setState(s))
      .catch(() => {});

    // Keep one reference so removeEventListener actually removes it.
    // (The original passed a fresh arrow function, so listeners leaked
    // every time the QAM panel was opened.)
    const listener = (data: any) => {
      if (alive) setState(data);
    };
    addEventListener("state", listener);

    return () => {
      alive = false;
      removeEventListener("state", listener);
    };
  }, []);

  return state;
}

const createWait = (flag: "loaded" | "logged_in") => {
  let done = false;
  let resolveFn!: (v: boolean) => void;
  let listener: ((s: any) => void) | null = null;
  const finish = (value: boolean) => {
    if (done) return;
    done = true;
    if (listener) removeEventListener("state", listener);
    resolveFn(value);
  };
  const promise = new Promise<boolean>((resolve) => {
    resolveFn = resolve;
    listener = (s: any) => {
      if (s?.[flag]) finish(true);
    };
    addEventListener("state", listener);
    call("get_state")
      .then((s: any) => {
        if (s?.[flag]) finish(true);
      })
      .catch(() => {});
  });
  return { promise, cancel: () => finish(false) };
};

export const waitLoaded = () => createWait("loaded");
export const waitLoggedIn = () => createWait("logged_in");
export const isLoaded = () => waitLoaded().promise;
export const isLoggedIn = () => waitLoggedIn().promise;
