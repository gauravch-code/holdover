import "@fontsource-variable/archivo/wdth.css";
import "@fontsource-variable/besley/wght.css";
import { render } from "preact";
import { useEffect, useState } from "preact/hooks";
import { Bench, createWorkspace } from "./bench";
import { EventPage } from "./event";
import { Events } from "./events";
import { time } from "./format";
import { Lines } from "./lines";
import { Recorder } from "./recorder";
import { go, link, setBase, usePath } from "./routes";
import { Store, useStore } from "./store";
import { stuckDeliveries } from "./story";
import "@fontsource-variable/national-park/wght.css";
import "./style.css";
import "./look-b.css";

// Only while choosing: ?look=a or ?look=b, remembered for this tab.
const look = new URLSearchParams(location.search).get("look");
if (look) sessionStorage.setItem("look", look);
document.documentElement.dataset.look = sessionStorage.getItem("look") ?? "b";

const REMEMBERED = "holdover.workspace";

function Root() {
  const path = usePath();
  const token = /^\/w\/([a-z2-9]{34})(?=\/|$)/.exec(path)?.[1] ?? null;
  const [error, setError] = useState<string | null>(null);

  const start = async () => {
    setError(null);
    try {
      const { token } = await createWorkspace();
      localStorage.setItem(REMEMBERED, token);
      history.replaceState(null, "", `/w/${token}`);
      dispatchEvent(new PopStateEvent("popstate"));
    } catch (e) {
      setError((e as Error).message);
    }
  };

  useEffect(() => {
    if (token) return void localStorage.setItem(REMEMBERED, token);
    const known = localStorage.getItem(REMEMBERED);
    if (known) {
      history.replaceState(null, "", `/w/${known}`);
      dispatchEvent(new PopStateEvent("popstate"));
    } else void start();
  }, [token]);

  if (token) return <Workspace key={token} token={token} restart={start} />;
  return error
    ? <Notice title="We couldn’t set up your workspace" text={error} action="Try again" run={start} />
    : <Loading text="Setting up your private workspace" />;
}

function Workspace({ token, restart }: { token: string; restart: () => Promise<void> }) {
  setBase(token);
  const [store] = useState(() => new Store(token));
  useStore(store);
  useEffect(() => () => store.dispose(), []);
  const [liveRequest, setLiveRequest] = useState(0);
  const path = usePath().replace(`/w/${token}`, "") || "/";
  const { world } = store;

  const stuck = world ? stuckDeliveries(world).length : 0;
  const down = world?.lanes.some((l) => l.state === "paused" || l.state === "probing");
  useEffect(() => {
    document.title = `${down ? "Down: " : stuck ? `(${stuck}) ` : ""}Holdover`;
  }, [down, stuck]);

  if (store.gone) return <Notice title="This workspace is gone" text={store.gone} action="Start a new one" run={restart} />;
  if (!world) {
    return store.offlineSince
      ? <Notice title="We can’t reach Holdover" text="Events are still being accepted if the problem is your connection. We’ll keep trying." />
      : <Loading text="Reading the record" />;
  }

  const seq = /^\/events\/(\d+)$/.exec(path)?.[1];
  const tab = (page: string, label: string, current: boolean) => (
    <a href={link(page)} aria-current={current ? "page" : undefined} onClick={(e) => { e.preventDefault(); go(link(page)); }}>{label}</a>
  );
  return (
    <>
      <header class="top">
        <a class="wordmark" href={link("")} onClick={(e) => { e.preventDefault(); go(link("")); }}>Holdover</a>
        <nav aria-label="Pages">
          {tab("", "Recorder", path === "/")}
          {tab("/events", "Events", path.startsWith("/events"))}
          {tab("/lines", "Lines", path === "/lines")}
        </nav>
      </header>
      {store.offlineSince && <p class="offline" role="alert">We can’t reach Holdover. This is what we knew at {time(store.offlineSince)}. Trying again.</p>}
      {seq ? <EventPage key={seq} store={store} world={world} seq={Number(seq)} go={go} />
        : path.startsWith("/events") ? <Events store={store} world={world} go={go} />
        : path === "/lines" ? <Lines store={store} world={world} />
        : <Recorder key={world.epoch} store={store} world={world} go={go} liveRequest={liveRequest} />}
      <Bench store={store} world={world} showLive={() => { setLiveRequest((n) => n + 1); if (path !== "/") go(link("")); }} />
    </>
  );
}

/** The recorder with nothing drawn yet, so the page doesn't jump when it is. */
function Loading({ text }: { text: string }) {
  return (
    <>
      <header class="top"><span class="wordmark">Holdover</span></header>
      <main class="loading">
        <section class="story" role="status"><h1>{text}…</h1></section>
        <div class="chart" aria-hidden="true">
          {[26, 26, 26, 92, 92].map((height, i) => (
            <div key={i} class={`row ${height > 26 ? "app" : "source"}`}><div class="label" /><div class="strip" style={{ height: `${height}px` }}><i class="pen-line" /></div></div>
          ))}
        </div>
      </main>
    </>
  );
}

function Notice({ title, text, action, run }: { title: string; text: string; action?: string; run?: () => Promise<void> }) {
  return <div class="center"><h1>{title}</h1><p>{text}</p>{action && <button class="primary" onClick={() => void run!()}>{action}</button>}</div>;
}

render(<Root />, document.getElementById("app")!);
