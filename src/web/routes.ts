import { useEffect, useState } from "preact/hooks";

/** Paths look like /w/<token>/events/12. Everything after the token is the page. */
export type Go = (path: string) => void;
let base = "";
export const setBase = (token: string) => void (base = `/w/${token}`);
export const link = (page: string) => `${base}${page}`;
export const eventPath = (seq: number) => link(`/events/${seq}`);

const listeners = new Set<() => void>();
export const go: Go = (path) => {
  history.pushState(null, "", path);
  scrollTo(0, 0);
  for (const listener of listeners) listener();
};

export function usePath(): string {
  const [path, setPath] = useState(location.pathname);
  useEffect(() => {
    const update = () => setPath(location.pathname);
    listeners.add(update);
    addEventListener("popstate", update);
    return () => {
      listeners.delete(update);
      removeEventListener("popstate", update);
    };
  }, []);
  return path;
}
