// The right-hand dock and the floating panes.
// - Top and bottom halves each hold tabs; click a tab to show that pane.
// - Drag a tab to the other half, or out over the design to float it.
// - Drag a floating pane's title bar onto either half to snap it back.
// - "+" adds a hidden pane to that half; the splitter and left edge resize.
import { Fragment, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Menu } from "@tauri-apps/api/menu";
import {
  PANES, PANE_IDS, activate, closePane, dockPane, floatPane, getLayout, moveFloat, openPanes, placeOf, raiseFloat, resetLayout, saveLayout,
  setDrag, setSplit, setWidth, useDock, useDrag, type Float, type PaneId, type Where,
} from "../lib/dock";
import { api } from "../lib/api";
import { t } from "../lib/i18n";
import { useStore } from "../lib/store";
import { LayersPanel } from "./LayersPanel";
import { InDesignrPane } from "./InDesignrPane";
import { ConsolePane, HistoryPane, JobPane, LaserPane, MovePane, PrintCutPane, RotaryPane } from "./LaserPanel";

const CONTENT: Record<PaneId, () => ReactNode> = {
  layers: () => <LayersPanel />,
  laser: () => <LaserPane />,
  console: () => <ConsolePane />,
  move: () => <MovePane />,
  job: () => <JobPane />,
  history: () => <HistoryPane />,
  printcut: () => <PrintCutPane />,
  rotary: () => <RotaryPane />,
  indesignr: () => <InDesignrPane />,
};

/** Which dock half (and tab slot) is under the pointer, ignoring floating panes and the drag ghost. */
function dropTarget(x: number, y: number): { over: Where | null; index: number | null } {
  for (const el of document.elementsFromPoint(x, y)) {
    const g = (el as HTMLElement).closest?.("[data-dock]") as HTMLElement | null;
    if (!g) continue;
    const over = g.dataset.dock as Where;
    // drop before the tab under the pointer, or after the last one
    const tabs = [...g.querySelectorAll<HTMLElement>(".dock-tab")];
    const strip = g.querySelector(".dock-tabs")?.getBoundingClientRect();
    let index: number | null = null;
    if (strip && y >= strip.top && y <= strip.bottom) {
      index = tabs.findIndex((tab) => x < tab.getBoundingClientRect().left + tab.offsetWidth / 2);
      if (index < 0) index = tabs.length;
    }
    return { over, index };
  }
  return { over: null, index: null };
}

/** Follow the mouse until it's released. */
function track(e: React.MouseEvent, move: (ev: MouseEvent) => void, up: (ev: MouseEvent) => void) {
  e.preventDefault();
  const mm = (ev: MouseEvent) => move(ev);
  const mu = (ev: MouseEvent) => {
    window.removeEventListener("mousemove", mm);
    window.removeEventListener("mouseup", mu);
    document.body.classList.remove("dock-dragging");
    up(ev);
  };
  document.body.classList.add("dock-dragging");
  window.addEventListener("mousemove", mm);
  window.addEventListener("mouseup", mu);
}

/** Press on a tab: a click activates it; a drag moves it to a half or floats it. */
function tabDown(e: React.MouseEvent, id: PaneId, where: Where) {
  if (e.button !== 0) return;
  const sx = e.clientX, sy = e.clientY;
  let moved = false;
  track(
    e,
    (ev) => {
      if (!moved && Math.hypot(ev.clientX - sx, ev.clientY - sy) < 5) return;
      moved = true;
      setDrag({ id, x: ev.clientX, y: ev.clientY, ...dropTarget(ev.clientX, ev.clientY) });
    },
    (ev) => {
      setDrag(null);
      if (!moved) return activate(where, id);
      const hit = dropTarget(ev.clientX, ev.clientY);
      if (hit.over) dockPane(id, hit.over, hit.index);
      else floatPane(id, Math.max(8, ev.clientX - 60), Math.max(8, ev.clientY - 14));
    },
  );
}

async function addMenu(where: Where) {
  const d = getLayout();
  const hidden = PANE_IDS.filter((id) => !placeOf(d, id));
  const menu = await Menu.new({
    items: [
      ...(hidden.length
        ? hidden.map((id) => ({ text: PANES[id].title, action: () => dockPane(id, where) }))
        : [{ text: t("All panes are showing"), enabled: false }]),
      { item: "Separator" as const },
      { text: t("Reset Panel Layout"), action: resetLayout },
    ],
  });
  await menu.popup();
}

function DockGroup({ where, grow, minHeight }: { where: Where; grow: number; minHeight?: number }) {
  const d = useDock();
  const drag = useDrag();
  const g = d[where];
  const dropping = drag?.over === where;
  return (
    <section className={`dock-group ${dropping ? "drop" : ""} ${g.tabs.length ? "" : "empty"}`} data-dock={where} style={{ flexGrow: grow, minHeight }}>
      <div className="dock-tabs">
        {g.tabs.map((id, i) => (
          <Fragment key={id}>
            {dropping && drag?.index === i && <span className="dock-caret" />}
            <div
              className={`dock-tab ${g.active === id ? "on" : ""} ${drag?.id === id ? "dragging" : ""}`}
              title={`${PANES[id].hint}\n${t("Drag to move, or out over the design to float it")}`}
              onMouseDown={(e) => tabDown(e, id, where)}
            >
              <span>{PANES[id].title}</span>
              <button className="dock-x" title={t("Close {title} (bring it back with +)", { title: PANES[id].title })} onMouseDown={(e) => e.stopPropagation()} onClick={() => closePane(id)}>
                ×
              </button>
            </div>
          </Fragment>
        ))}
        {dropping && drag?.index === g.tabs.length && <span className="dock-caret" />}
        <span className="spacer" />
        <button className="dock-btn" title={t("Show another pane here")} onClick={() => addMenu(where)}>＋</button>
      </div>
      {g.tabs.length ? (
        g.tabs.map((id) => (
          // inactive tabs stay mounted (hidden) so they keep their state
          // (in the bottom half they're laid out invisibly instead, so the half can be sized to the tallest)
          <div key={id} className={`dock-body${where === "bottom" && g.active !== id ? " offstage" : ""}`} hidden={where !== "bottom" && g.active !== id} data-pane={id}>
            {CONTENT[id]()}
          </div>
        ))
      ) : (
        <div className="dock-empty">{t("Drag a tab here, or use ＋")}</div>
      )}
    </section>
  );
}

/** Panes whose content is a list that keeps growing: they scroll, and don't set the bottom half's size. */
const GROWS = new Set<PaneId>(["console", "history", "layers"]);

/** The right-hand side of the window. */
export function DockSidebar() {
  const d = useDock();
  // keep the View menu's panel checkmarks in step with what's open
  useEffect(() => {
    api.setOpenPanels(openPanes(d)).catch(() => {});
  }, [d]);
  const ref = useRef<HTMLElement>(null);
  const topN = d.top.tabs.length, botN = d.bottom.tabs.length;
  // the bottom half never gets shorter than its tallest tab (lists that grow, like the
  // Console and History, scroll instead and don't count); a little of the top stays visible
  const [botMin, setBotMin] = useState(0);
  useLayoutEffect(() => {
    const aside = ref.current;
    const bottom = aside?.querySelector<HTMLElement>('[data-dock="bottom"]');
    if (!aside || !bottom || !topN || !botN) return setBotMin(0);
    const measure = () => {
      const tabs = bottom.querySelector<HTMLElement>(".dock-tabs")?.offsetHeight ?? 0;
      // a tab's content height: where its last element ends (not the body's own box, which for
      // the showing tab fills the half — measuring that made the minimum the current height)
      let tallest = 0;
      bottom.querySelectorAll<HTMLElement>(".dock-body").forEach((b) => {
        if (GROWS.has(b.dataset.pane as PaneId)) return;
        const top = b.getBoundingClientRect().top - b.scrollTop;
        let end = 0;
        for (const c of Array.from(b.children)) end = Math.max(end, c.getBoundingClientRect().bottom - top);
        const pad = parseFloat(getComputedStyle(b).paddingBottom) || 0;
        tallest = Math.max(tallest, end + pad);
      });
      setBotMin(Math.min(tabs + tallest, Math.max(0, aside.clientHeight - 140)));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(aside);
    bottom.querySelectorAll(".dock-body > *").forEach((el) => ro.observe(el));
    return () => ro.disconnect();
  }, [d, topN, botN]);
  // an empty half shrinks to its tab strip; the other takes the room
  const [gt, gb] = topN && botN ? [d.split, 1 - d.split] : topN ? [1, 0] : botN ? [0, 1] : [0.5, 0.5];
  const splitDown = (e: React.MouseEvent) => {
    const r = ref.current!.getBoundingClientRect();
    track(e, (ev) => setSplit((ev.clientY - r.top) / r.height), saveLayout);
  };
  const widthDown = (e: React.MouseEvent) => {
    const right = ref.current!.getBoundingClientRect().right;
    track(e, (ev) => setWidth(right - ev.clientX), saveLayout);
  };
  return (
    <aside className="sidebar dock" ref={ref} style={{ width: d.width }}>
      <div className="dock-resize" title={t("Drag to resize")} onMouseDown={widthDown} />
      <DockGroup where="top" grow={gt} />
      {topN > 0 && botN > 0 && <div className="dock-split" title={t("Drag to resize")} onMouseDown={splitDown} />}
      <DockGroup where="bottom" grow={gb} minHeight={botMin || undefined} />
    </aside>
  );
}

function FloatingPane({ f, z }: { f: Float; z: number }) {
  const titleDown = (e: React.MouseEvent) => {
    if (e.button !== 0) return;
    raiseFloat(f.id);
    const ox = e.clientX - f.x, oy = e.clientY - f.y;
    track(
      e,
      (ev) => {
        const x = Math.min(window.innerWidth - 60, Math.max(0, ev.clientX - ox));
        const y = Math.min(window.innerHeight - 30, Math.max(0, ev.clientY - oy));
        moveFloat(f.id, { x, y });
        setDrag({ id: f.id, x: ev.clientX, y: ev.clientY, ...dropTarget(ev.clientX, ev.clientY) });
      },
      (ev) => {
        setDrag(null);
        const hit = dropTarget(ev.clientX, ev.clientY);
        if (hit.over) dockPane(f.id, hit.over, hit.index); // snap back into the dock
        else saveLayout();
      },
    );
  };
  const sizeDown = (e: React.MouseEvent) => {
    e.stopPropagation();
    const sx = e.clientX, sy = e.clientY, w = f.w, h = f.h;
    track(e, (ev) => moveFloat(f.id, { w: Math.max(220, w + ev.clientX - sx), h: Math.max(160, h + ev.clientY - sy) }), saveLayout);
  };
  return (
    <div className="float-pane" style={{ left: f.x, top: f.y, width: f.w, height: f.h, zIndex: 30 + z }} onMouseDown={() => raiseFloat(f.id)}>
      <header onMouseDown={titleDown} title={t("Drag onto the top or bottom of the right-hand panel to dock it")}>
        <b>{PANES[f.id].title}</b>
        <span className="spacer" />
        <button className="dock-btn" title={t("Dock at the top")} onMouseDown={(e) => e.stopPropagation()} onClick={() => dockPane(f.id, "top")}>⬒</button>
        <button className="dock-btn" title={t("Dock at the bottom")} onMouseDown={(e) => e.stopPropagation()} onClick={() => dockPane(f.id, "bottom")}>⬓</button>
        <button className="dock-btn" title={t("Close (bring it back with + in the panel)")} onMouseDown={(e) => e.stopPropagation()} onClick={() => closePane(f.id)}>×</button>
      </header>
      <div className="dock-body">{CONTENT[f.id]()}</div>
      <div className="float-size" onMouseDown={sizeDown} />
    </div>
  );
}

/** Floating panes plus the label that follows a dragged tab. */
export function FloatingPanes() {
  const d = useDock();
  const drag = useDrag();
  const dragFloating = drag && d.floating.some((f) => f.id === drag.id);
  return (
    <>
      {d.floating.map((f, i) => <FloatingPane key={f.id} f={f} z={i} />)}
      {drag && !dragFloating && (
        <div className="dock-ghost" style={{ left: drag.x + 12, top: drag.y + 8 }}>
          {PANES[drag.id].title}
          <small>{drag.over === "top" ? t("Dock at the top") : drag.over ? t("Dock at the bottom") : t("Float here")}</small>
        </div>
      )}
    </>
  );
}
